#!/usr/bin/env node
/**
 * One database dump for the nightly timer. Linux systemd units call this
 * file. The same script runs on Windows: setting mode 600 is best-effort
 * there. It never puts the database URL on the command line, and it never
 * prints that URL.
 *
 * A dump is written under a temporary name, set to mode 600 and then renamed.
 * HAIL_BACKUP_KEEP (default 14) is how many finished dumps to keep.
 */
import { spawn } from "node:child_process";
import { chmod, open, readdir, rename, stat, statfs, unlink } from "node:fs/promises";
import { clearTimeout, setTimeout } from "node:timers";
import path from "node:path";
import { URL, pathToFileURL } from "node:url";

const DUMP = /^hail-\d{8}T\d{6}Z\.dump$/u;
const PARTIAL = /^hail-\d{8}T\d{6}Z\.dump\.partial$/u;
const KNOWN = new Set([
  "sslmode",
  "sslrootcert",
  "sslcert",
  "sslkey",
  "connect_timeout",
  "options",
  "host",
  "port",
  "dbname",
  "user",
  "password",
]);
const KEEP = /^[1-9]\d{0,4}$/u;
const SSL = /^[a-z0-9-]+$/u;
const DEFAULT_KEEP = 14;
const MAX_KEEP = 10000;
const DEFAULT_TIMEOUT_MS = 60 * 60 * 1000;

export function backupTimeout(raw) {
  if (raw === undefined || !/^\d+$/u.test(raw)) return DEFAULT_TIMEOUT_MS;
  const value = Number(raw);
  return value >= 1000 && value <= 24 * 60 * 60 * 1000 ? value : DEFAULT_TIMEOUT_MS;
}

/** How many dumps to keep. Empty means 14. Anything that is not 1..10000 is refused. */
export function parseKeep(raw) {
  if (raw === undefined || raw === "") return DEFAULT_KEEP;
  if (typeof raw !== "string" || !KEEP.test(raw)) return null;
  const value = Number(raw);
  return value <= MAX_KEEP ? value : null;
}

/** `hail-YYYYMMDDTHHMMSSZ.dump` in UTC, so the names sort oldest first. */
export function stampName(date) {
  const stamp = date
    .toISOString()
    .replace(/[-:]/gu, "")
    .replace(/\.\d{3}/u, "");
  return `hail-${stamp}.dump`;
}

/**
 * Finished dumps past `keep`, oldest first. A name that is not a dump is left
 * alone. The dump this run `made` counts as the newest, also when a file with
 * a later date is there because the clock was wrong once.
 */
export function chooseDrops(names, keep, made) {
  const others = names.filter((name) => DUMP.test(name) && name !== made).sort();
  const dumps = made === undefined || !names.includes(made) ? others : [...others, made];
  return dumps.length <= keep ? [] : dumps.slice(0, dumps.length - keep);
}

/**
 * The libpq variables for a postgres URL, or null when it is not one.
 * The URL itself is not copied into the result.
 */
export function libpqEnv(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") return null;
  const database = decodeURIComponent(parsed.pathname.replace(/^\//u, ""));
  if (database === "") return null;
  const env = {};
  if (parsed.hostname !== "")
    env.PGHOST = decodeURIComponent(parsed.hostname).replace(/^\[(.*)\]$/u, "$1");
  if (database !== "") env.PGDATABASE = database;
  if (parsed.port !== "") env.PGPORT = parsed.port;
  if (parsed.username !== "") env.PGUSER = decodeURIComponent(parsed.username);
  if (parsed.password !== "") env.PGPASSWORD = decodeURIComponent(parsed.password);
  const map = [
    ["sslmode", "PGSSLMODE"],
    ["sslrootcert", "PGSSLROOTCERT"],
    ["sslcert", "PGSSLCERT"],
    ["sslkey", "PGSSLKEY"],
    ["connect_timeout", "PGCONNECT_TIMEOUT"],
    ["options", "PGOPTIONS"],
    ["host", "PGHOST"],
    ["port", "PGPORT"],
    ["dbname", "PGDATABASE"],
    ["user", "PGUSER"],
    ["password", "PGPASSWORD"],
  ];
  for (const [key, value] of parsed.searchParams) {
    if (!KNOWN.has(key)) return { error: `HAIL_DATABASE_URL parameter is not supported: ${key}` };
    const target = map.find(([source]) => source === key)?.[1];
    if (target === "PGSSLMODE" && !SSL.test(value)) return null;
    env[target] = value;
  }
  return env;
}

/**
 * What one dump will run. `error` is a fixed sentence: it does not contain
 * the URL, the password or the value of a setting.
 */
export function backupPlan(env, now) {
  const dir = env.HAIL_BACKUP_DIR;
  if (dir === undefined || dir === "") return { error: "HAIL_BACKUP_DIR is not set" };
  const keep = parseKeep(env.HAIL_BACKUP_KEEP);
  if (keep === null) return { error: "HAIL_BACKUP_KEEP must be a whole number from 1 to 10000" };
  if (
    env.HAIL_BACKUP_MIN_FREE_DISK !== undefined &&
    parseSize(env.HAIL_BACKUP_MIN_FREE_DISK) === null
  )
    return {
      error: "HAIL_BACKUP_MIN_FREE_DISK must be a whole number with optional B, KB, MB, GB or TB",
    };
  const url = env.HAIL_DATABASE_URL;
  if (url === undefined || url.trim() === "") return { error: "HAIL_DATABASE_URL is not set" };
  const pg = libpqEnv(url.trim());
  if (pg === null) return { error: "HAIL_DATABASE_URL is not a postgres URL" };
  if ("error" in pg) return pg;
  const name = stampName(now);
  const childEnv = {};
  for (const key of ["PATH", "HOME", "LANG", "LC_ALL"]) {
    const value = env[key];
    if (value !== undefined) childEnv[key] = value;
  }
  for (const [key, value] of Object.entries(pg)) childEnv[key] = value;
  return {
    argv: [
      "pg_dump",
      "--file",
      path.join(dir, `${name}.partial`),
      "--no-password",
      "--format=custom",
    ],
    childEnv,
    partial: path.join(dir, `${name}.partial`),
    finalPath: path.join(dir, name),
    dir,
    keep,
    minFreeDisk: env.HAIL_BACKUP_MIN_FREE_DISK,
  };
}

/**
 * Runs the plan: dump, mode 600, rename, then drop the dumps past `keep`.
 * A failed dump removes the partial file and does not rename.
 */
export async function applyBackup(plan, io) {
  const before = await io.readdir(plan.dir);
  for (const name of before) {
    if (PARTIAL.test(name)) await io.unlink(path.join(plan.dir, name)).catch(() => undefined);
  }
  const finished = before.filter((name) => DUMP.test(name)).sort();
  const newest = finished.at(-1);
  const newestBytes = newest === undefined ? 0 : await io.size(path.join(plan.dir, newest));
  const freeBytes = await io.freeBytes(plan.dir);
  const floorBytes = parseSize(plan.minFreeDisk) ?? Number.POSITIVE_INFINITY;
  const margin = Math.max(64 * 1024 * 1024, Math.ceil(newestBytes * 0.2));
  const neededBytes = newestBytes + margin + floorBytes;
  if (freeBytes < neededBytes) {
    io.failure?.("space", { neededBytes, freeBytes });
    return false;
  }
  let code;
  try {
    code = await io.spawn(plan.argv, plan.childEnv);
  } catch {
    code = 1;
  }
  if (code !== 0) {
    io.failure?.("dump");
    await io.unlink(plan.partial).catch(() => undefined);
    return false;
  }
  try {
    await io.chmod(plan.partial, 0o600);
  } catch {
    if (io.platform !== "win32") {
      io.failure?.("invalid");
      await io.unlink(plan.partial).catch(() => undefined);
      return false;
    }
  }
  let complete;
  try {
    complete = await io.complete(plan.partial);
  } catch {
    io.failure?.("invalid");
    await io.unlink(plan.partial).catch(() => undefined);
    return false;
  }
  if (!complete) {
    io.failure?.("invalid");
    await io.unlink(plan.partial).catch(() => undefined);
    return false;
  }
  try {
    await io.sync(plan.partial);
  } catch {
    io.failure?.("save");
    await io.unlink(plan.partial).catch(() => undefined);
    return false;
  }
  try {
    await io.rename(plan.partial, plan.finalPath);
  } catch {
    io.failure?.("save");
    await io.unlink(plan.partial).catch(() => undefined);
    return false;
  }
  if (io.platform !== "win32") {
    try {
      await io.syncDir(plan.dir);
    } catch {
      io.failure?.("save");
      return false;
    }
  }
  const names = await io.readdir(plan.dir);
  for (const name of chooseDrops(names, plan.keep, path.basename(plan.finalPath))) {
    await io.unlink(path.join(plan.dir, name)).catch(() => undefined);
  }
  return true;
}

function parseSize(raw) {
  if (raw === undefined || raw === "") raw = "2GB";
  const match = /^(\d+)(B|KB|MB|GB|TB)?$/iu.exec(raw.trim());
  if (match === null) return null;
  const factor = { B: 1, KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3, TB: 1024 ** 4 };
  return Number(match[1]) * factor[(match[2] ?? "B").toUpperCase()];
}

async function main() {
  process.umask(0o077);
  const plan = backupPlan(process.env, new Date());
  if ("error" in plan) {
    console.error(`hail backup: ${plan.error}`);
    process.exitCode = 1;
    return;
  }
  const ok = await applyBackup(plan, {
    failure(kind, details) {
      if (kind === "space" && details !== undefined) {
        const mb = (bytes) => Math.ceil(bytes / (1024 * 1024));
        console.error(
          `hail backup: not enough space: need ${mb(details.neededBytes)} MB, free ${mb(details.freeBytes)} MB`,
        );
      } else if (kind === "dump") console.error("hail backup: pg_dump failed");
      else if (kind === "invalid") console.error("hail backup: the dump did not validate");
      else if (kind === "save") console.error("hail backup: the dump could not be saved");
    },
    spawn(argv, env) {
      return new Promise((resolve) => {
        const child = spawn(argv[0], argv.slice(1), {
          shell: false,
          windowsHide: true,
          // pg_dump errors can contain the database address; report only its exit.
          stdio: ["ignore", "ignore", "ignore"],
          env,
          detached: process.platform !== "win32",
        });
        const timer = setTimeout(() => {
          if (child.pid !== undefined) {
            try {
              process.kill(process.platform === "win32" ? child.pid : -child.pid, "SIGTERM");
            } catch {
              /* exited */
            }
            setTimeout(() => {
              try {
                process.kill(process.platform === "win32" ? child.pid : -child.pid, "SIGKILL");
              } catch {
                /* exited */
              }
            }, 1000).unref();
          }
          resolve(124);
        }, backupTimeout(process.env.HAIL_BACKUP_TIMEOUT_MS));
        timer.unref();
        child.on("error", () => {
          clearTimeout(timer);
          resolve(1);
        });
        child.on("close", (code) => {
          clearTimeout(timer);
          resolve(code ?? 1);
        });
      });
    },
    chmod,
    rename,
    unlink,
    readdir,
    platform: process.platform,
    age: async (file) =>
      (await import("node:fs/promises"))
        .stat(file)
        .then((stat) => stat.mtimeMs)
        .catch(() => null),
    async size(file) {
      return (await stat(file)).size;
    },
    async freeBytes(dir) {
      const space = await statfs(dir);
      return Number(space.bavail) * Number(space.bsize);
    },
    async sync(file) {
      const handle = await open(file, "r+");
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
    },
    async syncDir(dir) {
      const handle = await open(dir, "r");
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
    },
    async complete(file) {
      return this.spawn(["pg_restore", "--list", file], plan.childEnv).then((code) => code === 0);
    },
  });
  if (!ok) {
    // applyBackup reports the specific safe failure cause above.
    process.exitCode = 1;
  }
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(path.resolve(entry)).href) {
  main().catch(() => {
    console.error("hail backup: a backup filesystem operation failed");
    process.exitCode = 1;
  });
}

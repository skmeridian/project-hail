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
import { Buffer } from "node:buffer";
import { chmod, open, readdir, rename, unlink } from "node:fs/promises";
import { clearTimeout, setTimeout } from "node:timers";
import path from "node:path";
import { URL, pathToFileURL } from "node:url";

const DUMP = /^hail-\d{8}T\d{6}Z\.sql$/u;
const PARTIAL = /^hail-\d{8}T\d{6}Z\.sql\.partial$/u;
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

/** A pg_dump tail is complete only when its final marker is followed by trailer lines. */
export function completeDumpTail(bytes) {
  const text = Buffer.from(bytes).toString("utf8").replace(/\r\n/gu, "\n");
  const lines = text.split("\n");
  const marker = "-- PostgreSQL database dump complete";
  const index = lines.lastIndexOf(marker);
  if (index < 0) return false;
  return lines
    .slice(index + 1)
    .every(
      (line) => line === "" || line.startsWith("--") || /^\\unrestrict [A-Za-z0-9]+$/u.test(line),
    );
}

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

/** `hail-YYYYMMDDTHHMMSSZ.sql` in UTC, so the names sort oldest first. */
export function stampName(date) {
  const stamp = date
    .toISOString()
    .replace(/[-:]/gu, "")
    .replace(/\.\d{3}/u, "");
  return `hail-${stamp}.sql`;
}

/** Finished dumps past `keep`, oldest first. A name that is not a dump is left alone. */
export function chooseDrops(names, keep) {
  const dumps = names.filter((name) => DUMP.test(name)).sort();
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
  if (parsed.hostname !== "") env.PGHOST = decodeURIComponent(parsed.hostname).replace(/^\[(.*)\]$/u, "$1");
  if (database !== "") env.PGDATABASE = database;
  if (parsed.port !== "") env.PGPORT = parsed.port;
  if (parsed.username !== "") env.PGUSER = decodeURIComponent(parsed.username);
  if (parsed.password !== "") env.PGPASSWORD = decodeURIComponent(parsed.password);
  const map = {
    sslmode: "PGSSLMODE",
    sslrootcert: "PGSSLROOTCERT",
    sslcert: "PGSSLCERT",
    sslkey: "PGSSLKEY",
    connect_timeout: "PGCONNECT_TIMEOUT",
    options: "PGOPTIONS",
    host: "PGHOST",
    port: "PGPORT",
    dbname: "PGDATABASE",
    user: "PGUSER",
    password: "PGPASSWORD",
  };
  for (const [key, value] of parsed.searchParams) {
    if (!KNOWN.has(key)) return { error: `HAIL_DATABASE_URL parameter is not supported: ${key}` };
    const target = map[key];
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
  const url = env.HAIL_DATABASE_URL;
  if (url === undefined || url.trim() === "") return { error: "HAIL_DATABASE_URL is not set" };
  const pg = libpqEnv(url.trim());
  if (pg === null) return { error: "HAIL_DATABASE_URL is not a postgres URL" };
  if ("error" in pg) return pg;
  const name = stampName(now);
  const childEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (key !== "HAIL_DATABASE_URL" && value !== undefined) childEnv[key] = value;
  }
  for (const [key, value] of Object.entries(pg)) childEnv[key] = value;
  return {
    argv: [
      "pg_dump",
      "--file",
      path.join(dir, `${name}.partial`),
      "--no-password",
      "--format",
      "plain",
    ],
    childEnv,
    partial: path.join(dir, `${name}.partial`),
    finalPath: path.join(dir, name),
    dir,
    keep,
  };
}

/**
 * Runs the plan: dump, mode 600, rename, then drop the dumps past `keep`.
 * A failed dump removes the partial file and does not rename.
 */
export async function applyBackup(plan, io) {
  const before = await io.readdir(plan.dir);
  const now = Date.now();
  for (const name of before) {
    if (PARTIAL.test(name)) {
      const age = await io.age(path.join(plan.dir, name)).catch(() => null);
      if (age !== null && now - age > 24 * 60 * 60 * 1000)
        await io.unlink(path.join(plan.dir, name)).catch(() => undefined);
    }
  }
  let code;
  try {
    code = await io.spawn(plan.argv, plan.childEnv);
  } catch {
    code = 1;
  }
  if (code !== 0) {
    await io.unlink(plan.partial).catch(() => undefined);
    return false;
  }
  try {
    await io.chmod(plan.partial, 0o600);
  } catch {
    if (io.platform !== "win32") {
      await io.unlink(plan.partial).catch(() => undefined);
      return false;
    }
  }
  if (!(await io.complete(plan.partial))) {
    await io.unlink(plan.partial).catch(() => undefined);
    return false;
  }
  try {
    await io.rename(plan.partial, plan.finalPath);
  } catch {
    await io.unlink(plan.partial).catch(() => undefined);
    return false;
  }
  const names = await io.readdir(plan.dir);
  for (const name of chooseDrops(names, plan.keep)) {
    await io.unlink(path.join(plan.dir, name)).catch(() => undefined);
  }
  return true;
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
    spawn(argv, env) {
      return new Promise((resolve) => {
        const child = spawn(argv[0], argv.slice(1), {
          shell: false,
          windowsHide: true,
          // pg_dump's own words say why it failed. It never prints a password.
          stdio: ["ignore", "ignore", "inherit"],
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
    async complete(file) {
      let handle;
      try {
        handle = await open(file, "r");
        const stat = await handle.stat();
        const length = Math.min(stat.size, 1024);
        const buffer = Buffer.alloc(length);
        await handle.read(buffer, 0, length, stat.size - length);
        return completeDumpTail(buffer);
      } catch {
        return false;
      } finally {
        await handle?.close().catch(() => undefined);
      }
    },
  });
  if (!ok) {
    console.error("hail backup: pg_dump failed");
    process.exitCode = 1;
  }
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(path.resolve(entry)).href) {
  main().catch(() => {
    console.error("hail backup: pg_dump failed");
    process.exitCode = 1;
  });
}

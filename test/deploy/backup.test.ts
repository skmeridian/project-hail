import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile, chmod } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

import {
  applyBackup,
  completeDumpTail,
  backupPlan,
  chooseDrops,
  libpqEnv,
  parseKeep,
  stampName,
} from "../../deploy/systemd/backup.mjs";

const BACKUP_PROGRAM = fileURLToPath(new URL("../../deploy/systemd/backup.mjs", import.meta.url));
const run = (command: string, args: string[], env: NodeJS.ProcessEnv) =>
  new Promise<number>((resolve) => {
    const child = spawn(command, args, { env, stdio: "ignore" });
    child.on("error", () => resolve(1));
    child.on("close", (code) => resolve(code ?? 1));
  });

const PASSWORD = "pw-do-not-print";
const DATABASE_URL = `postgres://hail:${PASSWORD}@db.example.test:5432/hail?sslmode=require`;

describe("database backup", () => {
  it("keeps a whole number from 1 to 10000, and 14 when unset", () => {
    assert.equal(parseKeep(undefined), 14);
    assert.equal(parseKeep(""), 14);
    assert.equal(parseKeep("14"), 14);
    assert.equal(parseKeep("10000"), 10000);
    assert.equal(parseKeep("0"), null);
    assert.equal(parseKeep("-1"), null);
    assert.equal(parseKeep("1.5"), null);
    assert.equal(parseKeep("10001"), null);
    assert.equal(parseKeep("08"), null);
  });

  it("plans a dump to a temporary name and never puts the URL on the command line", () => {
    const now = new Date("2026-12-28T15:04:05.123Z");
    assert.equal(stampName(now), "hail-20261228T150405Z.sql");
    const plan = backupPlan(
      { HAIL_BACKUP_DIR: "backups", HAIL_DATABASE_URL: DATABASE_URL, HAIL_BACKUP_KEEP: "2" },
      now,
    );
    assert.ok(!("error" in plan));
    if ("error" in plan) return;
    const text = plan.argv.join(" ");
    assert.equal(text.includes(PASSWORD), false);
    assert.equal(text.includes(DATABASE_URL), false);
    assert.equal(text.includes("HAIL_DATABASE_URL"), false);
    assert.match(plan.argv[2] ?? "", /\.sql\.partial$/u);
    assert.match(plan.finalPath, /hail-20261228T150405Z\.sql$/u);
    assert.equal(Object.hasOwn(plan.childEnv, "HAIL_DATABASE_URL"), false);
    assert.equal(plan.childEnv["PGPASSWORD"], PASSWORD);
    assert.equal(plan.childEnv["PGHOST"], "db.example.test");
    assert.equal(plan.childEnv["PGDATABASE"], "hail");
    assert.equal(plan.childEnv["PGSSLMODE"], "require");
    assert.equal(plan.keep, 2);
    const refused = backupPlan(
      { HAIL_BACKUP_DIR: "backups", HAIL_DATABASE_URL: `mysql://root:${PASSWORD}@db/hail` },
      now,
    );
    assert.ok("error" in refused);
    if ("error" in refused) assert.equal(refused.error.includes(PASSWORD), false);
    assert.equal(libpqEnv("http://db.example.test/hail"), null);
    const six = libpqEnv("postgres://worker@[::1]:5432/hail");
    assert.ok(six !== null && !("error" in six));
    assert.equal(six["PGHOST"], "::1");
  });

  it("recognizes both pg_dump trailers, CRLF, cuts, and marker text in table data", () => {
    const marker = "--\n-- PostgreSQL database dump complete\n--\n\n";
    assert.equal(completeDumpTail(Buffer.from(`${marker}\\unrestrict abc123\n\n`)), true);
    assert.equal(completeDumpTail(Buffer.from(marker)), true);
    assert.equal(completeDumpTail(Buffer.from(marker.slice(0, 20))), false);
    assert.equal(
      completeDumpTail(
        Buffer.from(`COPY x (a) FROM stdin;\n-- PostgreSQL database dump complete\nmore data\n`),
      ),
      false,
    );
    assert.equal(completeDumpTail(Buffer.from(marker.replaceAll("\n", "\r\n"))), true);
  });

  it("runs the backup program with a restrictive umask, and handles failing and hanging pg_dump", async (t) => {
    if (process.platform === "win32")
      return t.skip("POSIX executable mode and process groups are required");
    const root = await mkdtemp(path.join(os.tmpdir(), "hail-backup-"));
    const bin = path.join(root, "bin");
    const out = path.join(root, "out");
    await mkdir(bin);
    await mkdir(out);
    const fake = path.join(bin, "pg_dump");
    const script = `#!/bin/sh\nfile=\nwhile [ $# -gt 0 ]; do if [ "$1" = --file ]; then shift; file=$1; fi; shift; done\nprintf '%s\\n' "--" "-- PostgreSQL database dump complete" "--" "" "\\\\unrestrict abc123" "" > "$file"\nstat -c %a "$file" > "$HAIL_MODE_FILE"\ncase "${"$HAIL_FAKE_MODE"}" in fail) exit 7;; hang) sleep 300;; esac\n`;
    await writeFile(fake, script, { mode: 0o700 });
    await chmod(fake, 0o700);
    const env = {
      ...process.env,
      PATH: `${bin}${path.delimiter}${process.env["PATH"] ?? ""}`,
      HAIL_BACKUP_DIR: out,
      HAIL_DATABASE_URL: "postgres:///hail",
      HAIL_MODE_FILE: path.join(root, "mode"),
      HOME: "/home/sk/hail-codex-tmp/hail-grok-ops/home",
    };
    assert.equal(
      await run(process.execPath, [BACKUP_PROGRAM], { ...env, HAIL_FAKE_MODE: "ok" }),
      0,
    );
    assert.equal((await readFile(env.HAIL_MODE_FILE, "utf8")).trim(), "600");
    assert.equal(
      (await readdir(out)).some((name) => name.endsWith(".sql")),
      true,
    );
    assert.equal(
      await run(process.execPath, [BACKUP_PROGRAM], { ...env, HAIL_FAKE_MODE: "fail" }),
      1,
    );
    assert.equal(
      await run(process.execPath, [BACKUP_PROGRAM], {
        ...env,
        HAIL_FAKE_MODE: "hang",
        HAIL_BACKUP_TIMEOUT_MS: "1500",
      }),
      1,
    );
    await rm(root, { recursive: true, force: true });
  });

  it("renames the temporary file after mode 600 and drops the oldest dumps past the keep count", async () => {
    const plan = backupPlan(
      {
        HAIL_BACKUP_DIR: "backups",
        HAIL_DATABASE_URL: "postgres://db.example.test/hail",
        HAIL_BACKUP_KEEP: "2",
      },
      new Date("2026-12-28T00:00:00.000Z"),
    );
    assert.ok(!("error" in plan));
    if ("error" in plan) return;
    const calls: string[] = [];
    const names = [
      "hail-20261226T000000Z.sql",
      "hail-20261227T000000Z.sql",
      "notes.txt",
      "hail-20261228T000000Z.sql",
    ];
    const ok = await applyBackup(plan, {
      spawn: (argv) => {
        calls.push(argv.join(" "));
        return Promise.resolve(0);
      },
      chmod: (target, mode) => {
        calls.push(`chmod ${String(mode)} ${target}`);
        return Promise.resolve();
      },
      rename: (from, to) => {
        calls.push(`rename ${from} ${to}`);
        return Promise.resolve();
      },
      unlink: (target) => {
        calls.push(`unlink ${target}`);
        return Promise.resolve();
      },
      readdir: () => Promise.resolve(names),
      age: () => Promise.resolve(null),
      complete: () => Promise.resolve(true),
    });
    assert.equal(ok, true);
    assert.match(calls[0] ?? "", /pg_dump/u);
    assert.equal(calls[1], `chmod ${String(0o600)} ${plan.partial}`);
    assert.equal(calls[2], `rename ${plan.partial} ${plan.finalPath}`);
    assert.deepEqual(
      calls.filter((call) => call.startsWith("unlink")),
      ["unlink backups/hail-20261226T000000Z.sql"],
    );
    assert.deepEqual(chooseDrops(names, 2), ["hail-20261226T000000Z.sql"]);
    const failed = await applyBackup(plan, {
      spawn: () => Promise.resolve(1),
      chmod: () => Promise.reject(new Error("no")),
      rename: () => Promise.reject(new Error("no")),
      unlink: (target) => {
        calls.push(`fail ${target}`);
        return Promise.resolve();
      },
      readdir: () => Promise.resolve([]),
      age: () => Promise.resolve(null),
      complete: () => Promise.resolve(true),
    });
    assert.equal(failed, false);
    assert.equal(calls.includes(`fail ${plan.partial}`), true);
  });

  it("rejects unknown URL parameters without exposing their values and accepts libpq options", () => {
    const pg = libpqEnv(
      "postgres:///hail?host=%2Fvar%2Frun%2Fpostgresql&sslrootcert=%2Fca.pem&connect_timeout=5&options=-c%20statement_timeout%3D5000",
    );
    assert.ok(pg && !("error" in pg));
    if (pg && !("error" in pg)) {
      assert.equal(pg["PGHOST"], "/var/run/postgresql");
      assert.equal(pg["PGSSLROOTCERT"], "/ca.pem");
      assert.equal(pg["PGCONNECT_TIMEOUT"], "5");
      assert.equal(pg["PGOPTIONS"], "-c statement_timeout=5000");
    }
    const refused = libpqEnv("postgres://host/db?private_name=never-print-me");
    assert.deepEqual(refused, {
      error: "HAIL_DATABASE_URL parameter is not supported: private_name",
    });
    assert.equal(JSON.stringify(refused).includes("never-print-me"), false);
  });

  it("removes only old Hail partials and rejects incomplete dumps before rename", async () => {
    const plan = backupPlan(
      { HAIL_BACKUP_DIR: "backups", HAIL_DATABASE_URL: "postgres:///hail" },
      new Date("2026-12-28T00:00:00Z"),
    );
    assert.ok(!("error" in plan));
    if ("error" in plan) return;
    const removed: string[] = [];
    let renamed = false;
    const ok = await applyBackup(plan, {
      spawn: () => Promise.resolve(0),
      chmod: () => Promise.resolve(),
      rename: () => {
        renamed = true;
        return Promise.resolve();
      },
      unlink: (target) => {
        removed.push(target);
        return Promise.resolve();
      },
      readdir: () => Promise.resolve(["hail-20260101T000000Z.sql.partial", "other.sql.partial"]),
      age: (target) =>
        Promise.resolve(target.includes("hail-") ? Date.now() - 25 * 60 * 60 * 1000 : null),
      complete: () => Promise.resolve(false),
    });
    assert.equal(ok, false);
    assert.equal(renamed, false);
    assert.deepEqual(removed, ["backups/hail-20260101T000000Z.sql.partial", plan.partial]);
  });

  it("keeps cleaning and writing when a listed partial disappears or cannot be statted", async () => {
    const plan = backupPlan(
      { HAIL_BACKUP_DIR: "backups", HAIL_DATABASE_URL: "postgres:///hail" },
      new Date("2026-12-28T00:00:00Z"),
    );
    assert.ok(!("error" in plan));
    if ("error" in plan) return;
    const ok = await applyBackup(plan, {
      spawn: () => Promise.resolve(0),
      chmod: () => Promise.resolve(),
      rename: () => Promise.resolve(),
      unlink: () => Promise.resolve(),
      readdir: () => Promise.resolve(["hail-20260101T000000Z.sql.partial"]),
      age: () => Promise.reject(new Error("ENOENT")),
      complete: () => Promise.resolve(true),
    });
    assert.equal(ok, true);
  });
});

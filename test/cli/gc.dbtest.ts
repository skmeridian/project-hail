import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

import { EXIT_FAILURE, EXIT_OK, runCli } from "../../src/cli/run.js";
import { createAdvisoryLock } from "../../src/core/advisoryLock.js";
import { connectDb } from "../../src/core/db.js";
import { readInstallationId } from "../../src/core/installation.js";
import { ensureManagedRoot } from "../../src/core/janitorScan.js";
import { readMigrations } from "../../src/core/migrate.js";
import { createProcessControl } from "../../src/runners/process/processControl.js";
import { createTreeKiller } from "../../src/runners/process/tree.js";
import { FakeClock } from "../fakes/clock.js";
import { FakeConfigFiles } from "../fakes/configFiles.js";
import { openTestDb, testDatabaseUrl } from "../core/support/testDb.js";
import type { TestDb } from "../core/support/testDb.js";
import { age, exists, linkDir, useTempRoot, writeFile } from "../util/fsRemove.support.js";
import { testContext } from "./support.js";

/** The example without its directories: each test gives its own, or none. */
const MINIMAL = readFileSync(
  new URL("../../examples/minimal.yaml", import.meta.url),
  "utf8",
).replace(/^workspace:\r?\n(?: .*\r?\n)+/mu, "");
const HOUR = 3_600_000;
const HOST = "host-a";

/** Every path under a directory, without following a link. */
async function tree(directory: string): Promise<string[]> {
  return (await fs.readdir(directory, { recursive: true })).sort();
}

describe("hail gc against Postgres and real directories", () => {
  const temp = useTempRoot("gc-cli");
  let scratch: TestDb;
  let base: string;
  let work: string;
  let host: string;

  before(async () => {
    scratch = await openTestDb();
  });
  after(async () => {
    await scratch.close();
  });
  beforeEach(async () => {
    await scratch.db.query("TRUNCATE job, agent_run, delivery, resource, resource_host CASCADE");
  });

  /** Two fresh, separate roots, removed after `fn`. */
  const withRoots = async (fn: () => Promise<void>): Promise<void> => {
    // The dot matters: the loader takes some long paths without one for an inline secret.
    base = await temp.dir("installation.d");
    work = path.join(base, "work");
    host = path.join(base, "host");
    await fs.mkdir(work);
    await fs.mkdir(host);
    try {
      await fn();
    } finally {
      await fs.rm(base, { recursive: true, force: true, maxRetries: 5 });
    }
  };
  const gc = async (workspace: object | null, argv: readonly string[] = ["--dry-run"]) => {
    const yaml =
      workspace === null ? MINIMAL : `${MINIMAL}\nworkspace: ${JSON.stringify(workspace)}\n`;
    const { context, out, err } = testContext({
      // Neither the webhook secret nor the app id: cleaning needs no code host credential.
      env: { HAIL_DATABASE_URL: testDatabaseUrl(), HAIL_APP_ID: "1001" },
      files: new FakeConfigFiles({ "hail.yaml": yaml }),
      connectDb,
      readMigrations: () => readMigrations(),
      hostname: HOST,
      clock: new FakeClock(new Date(Date.now() + 2 * HOUR)),
    });
    const args = ["gc", "--config", "hail.yaml", "--schema", scratch.schema, ...argv];
    return { code: await runCli(args, context), out: out(), err: err() };
  };
  /** Free space is not what these tests are about, so the machine's own must not matter. */
  const roots = (over: object = {}) => ({
    ...{ root: work, host_root: host, min_free_disk: "1B" },
    ...over,
  });

  /** A checkout of a job, registered by `onHost` and present on this disk. */
  const checkout = async (name: string, jobState: string, onHost = HOST): Promise<string> => {
    const { rows } = await scratch.db.query<{ id: string }>(
      `INSERT INTO job (kind, dedupe_key, thread_key, state, finished_at)
       VALUES ('run.review', $1, $1, $2, CASE WHEN $2 = 'done' THEN now() END) RETURNING id::text`,
      [name, jobState],
    );
    const locator = path.join(await fs.realpath(work), "jobs", name);
    await scratch.db.query(
      `INSERT INTO resource (kind, locator, host, owner_kind, owner_id,
                             created_at, expires_at, last_used_at, updated_at)
       VALUES ('workspace', $1, $2, 'job', $3, now(), now() + interval '1 day', now(), now())`,
      [locator, onHost, rows[0]?.id ?? ""],
    );
    await writeFile(path.join(locator, "repo", "file.txt"), 2048);
    return locator;
  };
  const ledger = async (): Promise<unknown> =>
    (await scratch.db.query("SELECT * FROM resource ORDER BY id")).rows;

  it("reports the leftovers of an ended job and changes nothing", async () => {
    await withRoots(async () => {
      const ended = await checkout("ended", "done");
      const running = await checkout("running", "claimed");
      const shared = await checkout("other-host", "claimed", "host-b");
      await writeFile(path.join(work, "notes-of-the-operator.txt"));
      await scratch.db.query(
        `INSERT INTO delivery (delivery_guid, event, received_at)
         VALUES ('d-old', 'push', now() - interval '60 days'), ('d-new', 'push', now())`,
      );
      const before = { files: await tree(base), rows: await ledger() };

      const { code, out } = await gc(roots());

      assert.equal(code, EXIT_OK, out);
      assert.match(out, /^hail gc \(dry run: nothing was changed\) on host-a\n/u);
      assert.ok(out.includes(`  would remove: workspace ${ended} (owner-gone, 2.0 KiB)\n`), out);
      assert.ok(out.includes("  database: would delete 1 rows from delivery\n"), out);
      for (const kept of [running, shared, "notes-of-the-operator"]) {
        assert.ok(!out.includes(kept), `${kept} must not be in the report:\n${out}`);
      }
      assert.deepEqual({ files: await tree(base), rows: await ledger() }, before);
      assert.equal((await scratch.db.query("SELECT 1 FROM resource_host")).rowCount, 0);
      assert.equal((await scratch.db.query("SELECT 1 FROM delivery")).rowCount, 2);
    });
  });

  it("reports untracked leftovers only under this installation's own marker", async () => {
    await withRoots(async () => {
      const jobs = { role: "work" as const, path: path.join(work, "jobs") };
      await ensureManagedRoot(jobs, await readInstallationId(scratch.db));
      const stray = path.join(jobs.path, "never-registered");
      await writeFile(path.join(stray, "file"), 1024);
      await age(path.join(stray, "file"), 3 * HOUR);
      await age(stray, 3 * HOUR);

      const ours = await gc(roots());
      assert.equal(ours.code, EXIT_OK, ours.out);
      assert.match(ours.out, /would remove: untracked work entry \S*never-registered \(orphan/u);

      await fs.writeFile(path.join(jobs.path, ".hail-root"), "installation: somebody-else\n");
      const theirs = await gc(roots());
      assert.equal(theirs.code, EXIT_FAILURE);
      assert.match(theirs.out, /warning \(root-foreign\)/u);
      assert.ok(!theirs.out.includes("never-registered"), theirs.out);
    });
  });

  it("does not look through a link, and says that a part was not read", async () => {
    await withRoots(async () => {
      const elsewhere = path.join(base, "elsewhere");
      const precious = path.join(elsewhere, "precious");
      await writeFile(path.join(elsewhere, ".hail-root"));
      await writeFile(path.join(precious, "doc"));
      await age(path.join(precious, "doc"), 900 * HOUR);
      await age(precious, 900 * HOUR);
      await linkDir(elsewhere, path.join(work, "jobs"));

      const { code, out } = await gc(roots());

      assert.equal(code, EXIT_FAILURE);
      assert.match(out, /warning \(root-unreadable\)/u);
      assert.ok(!out.includes("precious"), out);
    });
  });

  it("looks only at the database on a host without workspace roots", async () => {
    const { code, out } = await gc(null);
    assert.equal(code, EXIT_OK);
    assert.match(out, /no directory was looked at: workspace\.root and workspace\.host_root/u);
    assert.match(out, /database: would delete 0 rows from job\n/u);
    assert.doesNotMatch(out, /FAILED|skipped/u);
  });

  it("refuses a missing root before it connects", async () => {
    await withRoots(async () => {
      const missing = await gc({ root: work, host_root: path.join(base, "missing") }, []);
      assert.equal(missing.code, EXIT_FAILURE);
      assert.match(
        missing.err,
        /gc cannot start: workspace\.host_root: the directory does not exist/u,
      );
    });
  });

  it("removes what the dry run named and nothing else, and a second pass finds nothing", async () => {
    await withRoots(async () => {
      const ended = await checkout("ended", "done");
      const running = await checkout("running", "claimed");
      const shared = await checkout("other-host", "claimed", "host-b");
      const endedElsewhere = await checkout("other-host-ended", "done", "host-b");
      const precious = path.join(base, "elsewhere", "precious");
      await writeFile(precious);
      await linkDir(path.dirname(precious), path.join(ended, "repo", "link"));
      await scratch.db.query(
        `INSERT INTO delivery (delivery_guid, event, received_at)
         VALUES ('d-old', 'push', now() - interval '60 days'), ('d-new', 'push', now())`,
      );

      const { code, out } = await gc(roots(), []);

      assert.equal(code, EXIT_OK, out);
      assert.match(out, /^hail gc on host-a\n/u);
      assert.ok(out.includes(`  removed: workspace ${ended} (owner-gone, 2.0 KiB)\n`), out);
      assert.ok(out.includes("  database: deleted 1 rows from delivery\n"), out);
      assert.equal(await exists(ended), false);
      for (const kept of [running, shared, endedElsewhere, precious]) {
        assert.equal(await exists(kept), true, kept);
      }
      const left = await scratch.db.query("SELECT delivery_guid FROM delivery");
      assert.deepEqual(left.rows, [{ delivery_guid: "d-new" }]);
      const seen = await scratch.db.query("SELECT host FROM resource_host");
      assert.deepEqual(seen.rows, [{ host: HOST }]);

      const again = await gc(roots(), []);
      assert.equal(again.code, EXIT_OK);
      assert.match(again.out, /\n {2}nothing to remove\n/u);
    });
  });

  it("two passes at once remove each thing once", async () => {
    await withRoots(async () => {
      for (let n = 0; n < 6; n += 1) await checkout(`ended-${String(n)}`, "done");
      const passes = await Promise.all([gc(roots(), []), gc(roots(), [])]);
      assert.deepEqual(
        passes.map((pass) => pass.code),
        [EXIT_OK, EXIT_OK],
        passes.map((pass) => pass.out).join("\n"),
      );
      const removed = passes.flatMap((pass) => pass.out.match(/ removed: workspace/gu) ?? []);
      assert.equal(removed.length, 6);
      assert.deepEqual(await fs.readdir(path.join(work, "jobs")), []);
    });
  });

  it("stops the process of a run whose host died before it deletes the checkout", async () => {
    await withRoots(async () => {
      const ended = await checkout("crashed", "done");
      const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        ...{ cwd: ended, detached: true, stdio: "ignore" },
      });
      try {
        const pid = child.pid ?? assert.fail("the child did not start");
        const live = await createProcessControl({ killer: createTreeKiller() }).inspect(pid);
        await scratch.db.query(
          `INSERT INTO agent_run (id, job_id, thread_key, shadow, role, runner, host, state,
                                  started_at, heartbeat_at)
           SELECT gen_random_uuid()::text, id::text, thread_key, true, 'review', 'helper', $1, 'running',
                  now() - interval '1 day', now() FROM job`,
          [HOST],
        );
        await scratch.db.query(
          `INSERT INTO resource (kind, locator, generation, host, owner_kind, owner_id,
                                 created_at, expires_at, last_used_at, updated_at)
           SELECT 'process', $1, $2, $3, 'run', id::text, now(), now() + interval '1 day', now(), now()
             FROM agent_run`,
          [String(pid), live?.generation ?? "", HOST],
        );

        const alive = await gc(roots(), []);
        assert.match(alive.out, /nothing to remove/u, "the run has a heartbeat: hands off");
        assert.equal(child.exitCode ?? child.signalCode, null);

        const exited = once(child, "exit");
        await scratch.db.query("UPDATE agent_run SET heartbeat_at = now() - interval '1 day'");
        const { code, out } = await gc(roots(), []);
        assert.equal(code, EXIT_OK, out);
        await exited;
        assert.ok(out.indexOf("removed: process") < out.indexOf("removed: workspace"), out);
        assert.equal(await exists(ended), false);
      } finally {
        child.kill("SIGKILL");
      }
    });
  });

  it("removes an expired object cache only when no worker holds its lock", async () => {
    await withRoots(async () => {
      const mirror = path.join(await fs.realpath(host), "cache", "m-widgets.git");
      await writeFile(path.join(mirror, "objects", "pack"), 1024);
      await scratch.db.query(
        `INSERT INTO resource (kind, locator, host, owner_kind, owner_id,
                               created_at, expires_at, last_used_at, updated_at)
         VALUES ('cache', $1, $2, 'host', $2, now() - interval '9 days', now() - interval '2 days',
                 now() - interval '9 days', now() - interval '9 days')`,
        [mirror, HOST],
      );
      const release = await createAdvisoryLock(scratch.db)(mirror);
      const used = await gc(roots(), []);
      assert.equal(used.code, EXIT_OK, used.out);
      assert.match(used.out, /in use/u);
      assert.equal(await exists(mirror), true);

      await release();
      const free = await gc(roots(), []);
      assert.equal(free.code, EXIT_OK, free.out);
      assert.ok(free.out.includes(`removed: cache ${mirror}`), free.out);
      assert.equal(await exists(mirror), false);
    });
  });

  it("over the disk budget it removes idle kept checkouts, and records that agent jobs must wait", async () => {
    await withRoots(async () => {
      const kept = await checkout("kept", "done");
      await scratch.db.query(
        "UPDATE resource SET owner_kind = 'thread', owner_id = 'octo-org/widgets#7'",
      );
      const busy = await checkout("busy", "claimed");
      await writeFile(path.join(busy, "big"), 9000);

      const { code, out } = await gc(roots({ max_disk: "8KB" }), []);

      assert.equal(code, EXIT_OK, out);
      assert.match(out, /removed: workspace \S*kept \(disk-pressure/u);
      assert.match(out, /warning \(over-budget\)/u);
      assert.match(out, /disk after: REFUSING agent jobs \(max-disk\)/u);
      assert.deepEqual([await exists(kept), await exists(busy)], [false, true]);
      const verdict = await scratch.db.query("SELECT disk_blocked FROM resource_host");
      assert.deepEqual(verdict.rows, [{ disk_blocked: "max-disk" }]);
    });
  });

  describe("a container that comes back under another name on the same volume", () => {
    /**
     * `host-b` was the container before, and was seen two hours ago; this one is
     * `host-a`. Its own clock is two hours ahead, which must decide nothing.
     */
    const left = async (jobState = "done"): Promise<string> => {
      const id = await readInstallationId(scratch.db);
      for (const dir of ["jobs", "threads", "deps"]) {
        await ensureManagedRoot({ role: "work", path: path.join(work, dir) }, id);
      }
      const locator = await checkout("before", jobState, "host-b");
      await writeFile(path.join(locator, "big"), 9000);
      await scratch.db.query(
        "UPDATE resource SET updated_at = now() - interval '2 hours', last_used_at = now() - interval '2 hours'",
      );
      await scratch.db.query(
        "INSERT INTO resource_host (host, last_seen_at) VALUES ('host-b', now() - interval '2 hours')",
      );
      return locator;
    };
    const full = () => roots({ max_disk: "8KB" });
    const live = async (): Promise<number> =>
      (await scratch.db.query("SELECT 1 FROM resource WHERE state <> 'released'")).rowCount;

    it("holds back agent jobs until an operator gives the old name up", async () => {
      await withRoots(async () => {
        const locator = await left();
        const stuck = await gc(full(), []);
        assert.match(stuck.out, /disk after: REFUSING agent jobs \(max-disk\)/u);
        assert.match(stuck.out, /warning \(silent-host\).*hail gc --host-gone host-b\n/u);
        assert.equal(await exists(locator), true);

        const dry = await gc(full(), ["--host-gone", "host-b", "--dry-run"]);
        assert.equal(dry.code, EXIT_OK, dry.err);
        assert.ok(dry.out.includes(`  would forget: workspace ${locator}\n`), dry.out);
        assert.equal(await live(), 1);

        const given = await gc(full(), ["--host-gone", "host-b"]);
        assert.equal(given.code, EXIT_OK, given.err);
        assert.ok(given.out.includes(`  forgot: workspace ${locator}\n`), given.out);
        assert.match(given.err, /"event":"gc\.host-forgotten".*"host":"host-b"/u);
        assert.match(given.err, /"rows":1/u);
        assert.equal(await live(), 0);
        assert.equal(await exists(locator), true, "the command itself removes no file");

        const { out } = await gc(full(), []);
        assert.match(out, /removed: untracked work entry \S*before \(orphan/u);
        assert.match(out, /disk after: accepting agent jobs/u);
        assert.equal(await exists(locator), false);
      });
    });

    it("gives a silent host up by itself after a week on the database's clock", async () => {
      await withRoots(async () => {
        await left();
        const seen = async (ago: string): Promise<number> => {
          await scratch.db.query(
            "UPDATE resource_host SET last_seen_at = now() - $1::interval WHERE host = 'host-b'",
            [ago],
          );
          assert.equal((await gc(full(), [])).code, EXIT_OK);
          return live();
        };
        assert.equal(await seen("6 days 23 hours"), 1, "a week only on this host's clock");
        assert.equal(await seen("7 days 1 minute"), 0);
      });
    });

    const alive: Readonly<Record<string, readonly [string, RegExp]>> = {
      "a job it still holds, however silent": [
        `INSERT INTO job (kind, dedupe_key, thread_key, state, claimed_by, claimed_at, heartbeat_at)
         VALUES ('route', 'held', 'held', 'claimed', 'host-b:1:g', now() - interval '9 days', now() - interval '9 days')`,
        /still holds 1 claimed jobs/u,
      ],
      "an agent run that has not ended": [
        `INSERT INTO agent_run (id, job_id, thread_key, shadow, role, runner, host, state, heartbeat_at)
         VALUES ('run', '0', 't', false, 'fixer', 'alpha', 'host-b', 'running', now() - interval '9 days')`,
        /1 agent runs that have not ended/u,
      ],
      "a cleaning pass a quarter of an hour ago": [
        "UPDATE resource_host SET last_seen_at = now() - interval '15 minutes'",
        /gave a sign of life at/u,
      ],
      "a sign of life older than half an hour, but not older than a leftover must be": [
        "UPDATE resource_host SET last_seen_at = now() - interval '80 minutes'",
        /silent for 90 minutes/u,
      ],
    };
    for (const [what, [sql, why]] of Object.entries(alive)) {
      it(`does not give up a host with ${what}`, async () => {
        await withRoots(async () => {
          await left();
          await scratch.db.query(sql);
          const { code, err } = await gc(full(), ["--host-gone", "host-b"]);
          assert.equal(code, EXIT_FAILURE);
          assert.match(err, why);
          assert.equal(await live(), 1);
        });
      });
    }

    it("does not give up this host, and keeps what a job elsewhere uses", async () => {
      await withRoots(async () => {
        await left("claimed"); // claimed by nobody named: another worker has the job now
        const own = await gc(full(), ["--host-gone", HOST]);
        assert.equal(own.code, EXIT_FAILURE);
        assert.match(own.err, /host-a is this host/u);
        const { code, out } = await gc(full(), ["--host-gone", "host-b"]);
        assert.equal(code, EXIT_OK);
        assert.match(out, /kept: workspace .*a live job or run uses it/u);
        assert.equal(await live(), 1);
      });
    });
  });
});

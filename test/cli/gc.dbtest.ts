import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

import { EXIT_FAILURE, EXIT_OK, runCli } from "../../src/cli/run.js";
import { connectDb } from "../../src/core/db.js";
import { readInstallationId } from "../../src/core/installation.js";
import { ensureManagedRoot } from "../../src/core/janitorScan.js";
import { readMigrations } from "../../src/core/migrate.js";
import { FakeClock } from "../fakes/clock.js";
import { FakeConfigFiles } from "../fakes/configFiles.js";
import { openTestDb, testDatabaseUrl } from "../core/support/testDb.js";
import type { TestDb } from "../core/support/testDb.js";
import { age, linkDir, useTempRoot, writeFile } from "../util/fsRemove.support.js";
import { testContext } from "./support.js";

const MINIMAL = readFileSync(new URL("../../examples/minimal.yaml", import.meta.url), "utf8");
const HOUR = 3_600_000;
const HOST = "host-a";

/** Every path under a directory, without following a link. */
async function tree(directory: string): Promise<string[]> {
  return (await fs.readdir(directory, { recursive: true })).sort();
}

describe("hail gc --dry-run against Postgres and real directories", () => {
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
    await scratch.db.query("TRUNCATE job, delivery, resource, resource_host CASCADE");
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
  const roots = () => ({ root: work, host_root: host });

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

  it("refuses a missing root, and a run without --dry-run", async () => {
    await withRoots(async () => {
      const missing = await gc({ root: work, host_root: path.join(base, "missing") });
      assert.equal(missing.code, EXIT_FAILURE);
      assert.match(missing.err, /gc cannot start: workspace\.root and workspace\.host_root must/u);

      const ended = await checkout("ended", "done");
      const real = await gc(roots(), []);
      assert.equal(real.code, EXIT_FAILURE);
      assert.match(real.err, /gc needs --dry-run/u);
      assert.equal((await fs.lstat(ended)).isDirectory(), true);
    });
  });
});

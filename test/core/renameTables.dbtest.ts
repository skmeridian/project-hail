// A repository rename against the migrated schema: every table that names a
// thread or a repository is either moved with the thread or listed here with
// the reason it is not. A new such table fails this test until it is handled.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import { createBreakerStore } from "../../src/core/breakerStore.js";
import type { Db, SqlParam } from "../../src/core/db.js";
import { unfenced } from "../../src/core/ownershipFence.js";
import { PgThreadStore } from "../../src/core/threads.js";
import type { Queryable } from "../../src/core/usageStore.js";
import { openTestDb } from "./support/testDb.js";
import type { TestDb } from "./support/testDb.js";

const OLD = "octo-org/gadgets";
const NEW = "octo-org/widgets";
const NOW = new Date("2031-03-04T12:00:00Z");

/** Tables that keep the old name, and why that is right. */
const LEFT_ALONE: Readonly<Record<string, string>> = {
  audit: "append-only history: it says what was true when it was written",
  breaker_audit: "append-only history: it says what was true when it was written",
  build_item: "keyed by the immutable repository id",
  build_result: "keyed by the immutable repository id and deleted with its build item",
  plan_answer: "keyed by the immutable repository id and deleted with its build item",
  claim_turn: "only says whose turn it is; a repository without a row is served first, once",
  delivery: "a record of what was received, found by delivery id",
  processed_event:
    "written at ingest, before the thread is known; a version seen again under the new name is taken in once more, which is harmless",
  repo_ownership: "keyed by the immutable repository id",
  scan_result: "keyed by the immutable repository id",
  resource: "names a checkout on one host; the janitor removes it when it expires",
};

/** Columns that hold a thread key, a repository name or either. */
const NAMING = `column_name ~ '(thread|repo)' OR column_name IN ('scope_id', 'owner_id')`;

let testDb: TestDb;

before(async () => {
  testDb = await openTestDb();
});
after(async () => {
  await testDb.close();
});

const see = (repo: string, pr: number, db: Db = testDb.db) =>
  new PgThreadStore(db, { fence: unfenced("rename tests without an owner") }).ensure(
    `${repo}#${String(pr)}`,
    repo,
    pr,
    "repo-42",
  );

const driver = (): Queryable => ({
  query: (text, values) => testDb.db.query(text, values as readonly SqlParam[] | undefined),
});

/** Stores a poll cursor for a repository key, recognisable by `since`. */
const poll = (key: string, since: string) =>
  testDb.db.query("INSERT INTO poll_cursor (repo_key, cursor, revision) VALUES ($1, $2, 5)", [
    key,
    JSON.stringify({ version: 1, since, baselineAt: null, prs: {} }),
  ]);
const cursors = async (): Promise<unknown[]> =>
  (
    await testDb.db.query(
      "SELECT repo_key, cursor->>'since' AS since, revision::int FROM poll_cursor ORDER BY 1",
    )
  ).rows;

/** The tables whose naming column a rename writes, taken from the statements it really runs. */
async function movedTables(): Promise<Set<string>> {
  const moved = new Set<string>();
  const watching: Db = {
    query: (text, params) => testDb.db.query(text, params),
    retry: (safety, fn) => testDb.db.retry(safety, fn),
    close: () => Promise.resolve(),
    transaction: (fn) =>
      testDb.db.transaction((tx) =>
        fn({
          query: (text, params) => {
            const write =
              /^\s*(?:UPDATE (\w+)(?: \w+)?\s+SET (?:thread_key|scope_id) = \$2|INSERT INTO (\w+) \((?:thread_key|repo_key|forge, repo_id, repo\b))/u.exec(
                text,
              );
            const table = write?.[1] ?? write?.[2];
            if (table !== undefined) moved.add(table);
            return tx.query(text, params);
          },
        }),
      ),
  };
  await see(OLD, 1);
  await poll(OLD, "moves");
  await see(NEW, 1, watching);
  await testDb.db.query("DELETE FROM poll_cursor");
  return moved;
}

describe("a repository rename", () => {
  it("moves every table that names a thread or a repository, or leaves it for a stated reason", async () => {
    const found = await testDb.db.query<{ name: string }>(
      `SELECT DISTINCT table_name AS name FROM information_schema.columns
       WHERE table_schema = $1 AND (${NAMING}) ORDER BY 1`,
      [testDb.schema],
    );
    const naming = found.rows.map((row) => row.name);
    const moved = await movedTables();
    assert.deepEqual(
      naming.filter((table) => !moved.has(table) && !(table in LEFT_ALONE)),
      [],
      "handle these in `rekey` (src/core/threads.ts) or list them in LEFT_ALONE with a reason",
    );
    assert.deepEqual(
      Object.keys(LEFT_ALONE).filter((table) => moved.has(table) || !naming.includes(table)),
      [],
      "these are listed as left alone but are moved, or no longer exist",
    );
  });

  it("finds the preserved patch of an interrupted run", async () => {
    await see(OLD, 7);
    await testDb.db.query(
      `INSERT INTO preserved_work
         (id, thread_key, head_sha, base_sha, run_id, bytes, sha256, patch, created_at)
       VALUES ('patch-1', $1, 'aaa', 'bbb', 'run-1', 4, 'digest', 'diff', now())`,
      [`${OLD}#7`],
    );
    await see(NEW, 7);
    const rows = await testDb.db.query("SELECT thread_key FROM preserved_work");
    assert.deepEqual(rows.rows, [{ thread_key: `${NEW}#7` }]);
  });

  it("keeps a paused pull request paused, and a newer pause stands", async () => {
    const breakers = createBreakerStore(driver(), () => NOW);
    const pause = (repo: string, pr: number, reason: string) =>
      breakers.open({
        scope: "thread",
        scopeId: `${repo}#${String(pr)}`,
        reason,
        until: null,
        nextProbeAt: null,
        detail: {},
      });
    await see(OLD, 8);
    await pause(OLD, 8, "budget");
    await see(NEW, 8);
    assert.equal((await breakers.get("thread", `${NEW}#8`))?.reason, "budget");
    await see(OLD, 9);
    await pause(OLD, 9, "older");
    await pause(NEW, 9, "newer");
    await see(NEW, 9);
    assert.equal((await breakers.get("thread", `${NEW}#9`))?.reason, "newer");
    assert.equal(await breakers.get("thread", `${OLD}#9`), null);
  });

  describe("and its poll cursor", () => {
    const A = "octo-org/first";
    const B = "octo-org/second";
    const as = (repoId: string, repo: string, pr: number, forge = "") =>
      new PgThreadStore(testDb.db, { fence: unfenced("rename tests without an owner") }).ensure(
        `${repo}#${String(pr)}${forge}`,
        repo,
        pr,
        repoId,
      );
    beforeEach(async () => {
      await testDb.db.query("TRUNCATE poll_cursor, repo_name, thread CASCADE");
    });

    it("moves to the new name, whichever pull request is seen first", async () => {
      await as("1", A, 1);
      await poll(A, "seen");
      // A pull request nobody met before: its thread is created, not re-keyed.
      await as("1", B, 2);
      assert.deepEqual(await cursors(), [{ repo_key: B, since: "seen", revision: 5 }]);
      await as("1", B, 1);
      assert.deepEqual(await cursors(), [{ repo_key: B, since: "seen", revision: 5 }]);
    });

    it("keeps the code host in the key", async () => {
      await as("1", A, 1, "@second-host");
      await poll(`${A}@second-host`, "seen");
      await poll(A, "of the default forge");
      await as("1", B, 1, "@second-host");
      assert.deepEqual(await cursors(), [
        { repo_key: A, since: "of the default forge", revision: 5 },
        { repo_key: `${B}@second-host`, since: "seen", revision: 5 },
      ]);
    });

    it("is dropped under both names when both have one", async () => {
      await as("1", A, 1);
      await poll(A, "old name");
      await poll(B, "new name");
      await as("1", B, 1);
      assert.deepEqual(await cursors(), []);
    });

    it("is not inherited by another repository that takes the name", async () => {
      await as("1", A, 1);
      await poll(A, "of the first repository");
      await as("2", A, 2);
      assert.deepEqual(await cursors(), []);
      await poll(A, "of the second repository");
      await as("1", B, 1);
      assert.deepEqual(await cursors(), [
        { repo_key: A, since: "of the second repository", revision: 5 },
      ]);
    });
  });
});

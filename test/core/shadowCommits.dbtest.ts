import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import { unfenced } from "../../src/core/ownershipFence.js";
import { DEFAULT_RETENTION_DAYS, retentionRules, runRetention } from "../../src/core/retention.js";
import {
  MAX_SHADOW_BUNDLE_BYTES,
  PgShadowCommitStore,
  SHADOW_COMMITS_KEPT,
} from "../../src/core/shadowCommits.js";
import type { ShadowCommit } from "../../src/core/shadowCommits.js";
import { PgThreadStore } from "../../src/core/threads.js";
import { openTestDb } from "./support/testDb.js";
import type { TestDb } from "./support/testDb.js";

const KEY = "octo-org/widgets#1";
const sha = (letter: string): string => letter.repeat(40);
const NOW = new Date("2026-01-20T00:00:00Z");
const daysAgo = (days: number): Date => new Date(NOW.getTime() - days * 86_400_000);
const COMMIT: ShadowCommit = {
  headSha: sha("a"),
  parentSha: sha("b"),
  remoteSha: sha("c"),
  bundle: new Uint8Array([0, 1, 255]),
};

let testDb: TestDb;
let shadow: boolean;
let store: PgShadowCommitStore;
const fence = unfenced("the fence has a test of its own (storeFence.dbtest.ts)");
const rows = async (): Promise<unknown[]> =>
  (await testDb.db.query("SELECT thread_key, head_sha FROM shadow_commit ORDER BY 1, 2")).rows;

before(async () => {
  testDb = await openTestDb();
});
after(async () => {
  await testDb.close();
});
beforeEach(async () => {
  await testDb.db.query("TRUNCATE shadow_commit, thread, job");
  shadow = true;
  store = new PgShadowCommitStore(testDb.db, { isShadow: () => shadow, fence });
});

describe("PgShadowCommitStore", () => {
  it("gives back exactly what was stored, and storing twice changes nothing", async () => {
    await store.save(KEY, COMMIT, NOW);
    await store.save(KEY, COMMIT, NOW);
    assert.deepEqual(await store.read(KEY, COMMIT.headSha), COMMIT);
    assert.equal((await rows()).length, 1);
    assert.equal(await store.read(KEY, sha("d")), null);
    assert.equal(await store.read("octo-org/widgets#2", COMMIT.headSha), null);
  });

  it("neither stores nor reads once the repository is live", async () => {
    await store.save(KEY, COMMIT, NOW);
    shadow = false;
    assert.equal(await store.read(KEY, COMMIT.headSha), null);
    await assert.rejects(store.save(KEY, { ...COMMIT, headSha: sha("d") }, NOW), /live/u);
    assert.equal((await rows()).length, 1);
    await assert.rejects(testDb.db.query("UPDATE shadow_commit SET shadow = false"), /check/u);
  });

  it("refuses a bundle over the limit and hides a damaged one", async () => {
    const bundle = new Uint8Array(MAX_SHADOW_BUNDLE_BYTES + 1);
    await assert.rejects(store.save(KEY, { ...COMMIT, bundle }, NOW), RangeError);
    assert.deepEqual(await rows(), []);
    await store.save(KEY, COMMIT, NOW);
    await testDb.db.query("UPDATE shadow_commit SET bundle = $1", [Buffer.from([9])]);
    assert.equal(await store.read(KEY, COMMIT.headSha), null);
  });

  it("drops the thread's commits on a head that was left, and no other thread's", async () => {
    const other = "octo-org/widgets#2";
    await store.save(KEY, COMMIT, NOW);
    await store.save(other, COMMIT, NOW);
    await store.save(KEY, { ...COMMIT, headSha: sha("d"), parentSha: sha("a") }, NOW);
    assert.equal(
      (await rows()).length,
      3,
      "a second round on the same remote head keeps the first",
    );
    await store.save(KEY, { ...COMMIT, headSha: sha("e"), remoteSha: sha("f") }, NOW);
    assert.deepEqual(await rows(), [
      { thread_key: KEY, head_sha: sha("e") },
      { thread_key: other, head_sha: sha("a") },
    ]);
  });

  /** A job of the pull request in the given state that names a commit. */
  const job = (threadKey: string, state: string, commitSha: string) =>
    testDb.db.query(
      `INSERT INTO job (kind, dedupe_key, thread_key, state, payload, finished_at)
       VALUES ('run.fixer', $1, $2, $3, $4::jsonb, CASE WHEN $3 = 'done' THEN now() END)`,
      [`${threadKey}:${state}`, threadKey, state, JSON.stringify({ subject: { commitSha } })],
    );
  const heads = async (threadKey = KEY): Promise<unknown[]> =>
    (
      await testDb.db.query("SELECT head_sha FROM shadow_commit WHERE thread_key = $1 ORDER BY 1", [
        threadKey,
      ])
    ).rows.map((row) => row["head_sha"]);

  it("keeps the newest few of a pull request, and one that a waiting round names", async () => {
    const other = "octo-org/widgets#2";
    await store.save(other, COMMIT, daysAgo(9));
    const letters = ["a", "b", "c", "d", "e", "f"];
    await job(KEY, "queued", sha("a"));
    await job(KEY, "done", sha("b"));
    for (const [index, letter] of letters.entries()) {
      await store.save(KEY, { ...COMMIT, headSha: sha(letter) }, daysAgo(6 - index));
    }
    assert.equal(SHADOW_COMMITS_KEPT, 3);
    assert.deepEqual(await heads(), ["a", "d", "e", "f"].map(sha));
    assert.deepEqual(await heads(other), [sha("a")], "another pull request is not touched");
    await testDb.db.query("UPDATE job SET state = 'done', finished_at = now()");
    // Saving an old commit again must not cost it its row at once.
    await store.save(KEY, { ...COMMIT, headSha: sha("a") }, NOW);
    assert.deepEqual(await heads(), ["a", "d", "e", "f"].map(sha));
    await store.save(KEY, { ...COMMIT, headSha: sha("0") }, NOW);
    assert.deepEqual(await heads(), ["0", "e", "f"].map(sha));
  });

  it("goes when the pull request is seen closed, and only then", async () => {
    const threads = new PgThreadStore(testDb.db, { fence });
    const other = "octo-org/widgets#2";
    for (const key of [KEY, other]) await store.save(key, COMMIT, NOW);
    await threads.ensure(KEY, "octo-org/widgets", 1);
    await threads.setClosed(KEY, false);
    assert.equal((await rows()).length, 2);
    await threads.setClosed(KEY, true);
    assert.deepEqual(await heads(), []);
    // Seen closed again: a commit stored in between goes as well.
    await store.save(KEY, COMMIT, NOW);
    await threads.setClosed(KEY, true);
    assert.deepEqual(await heads(), []);
    assert.deepEqual(await heads(other), [sha("a")]);
  });

  it("is removed by retention after its age", async () => {
    await store.save(KEY, COMMIT, daysAgo(8));
    await store.save("octo-org/widgets#2", COMMIT, daysAgo(6));
    // Old, but a paused round still waits for it.
    await store.save("octo-org/widgets#3", COMMIT, daysAgo(8));
    await job("octo-org/widgets#3", "queued", COMMIT.headSha);
    const rules = retentionRules(DEFAULT_RETENTION_DAYS).filter(
      (rule) => rule.table === "shadow_commit",
    );
    const db = {
      query: (text: string, values?: unknown[]) => testDb.db.query(text, values as string[]),
    };
    const [result] = await runRetention(db, rules, { now: () => NOW });
    assert.deepEqual([result?.rows, result?.status], [1, "done"]);
    assert.deepEqual(await rows(), [
      { thread_key: "octo-org/widgets#2", head_sha: sha("a") },
      { thread_key: "octo-org/widgets#3", head_sha: sha("a") },
    ]);
  });

  it("follows a renamed repository, also when the new name already holds the commit", async () => {
    const threads = new PgThreadStore(testDb.db, { fence });
    await threads.ensure(KEY, "octo-org/widgets", 1, "101");
    const renamed = "octo-org/renamed#1";
    await store.save(KEY, COMMIT, NOW);
    await store.save(renamed, COMMIT, NOW);
    await threads.ensure(renamed, "octo-org/renamed", 1, "101");
    assert.deepEqual(await rows(), [{ thread_key: renamed, head_sha: sha("a") }]);
  });
});

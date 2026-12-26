import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import { sha256Hex } from "../../src/core/artifacts.js";
import { unfenced } from "../../src/core/ownershipFence.js";
import { DEFAULT_RETENTION_DAYS, retentionRules, runRetention } from "../../src/core/retention.js";
import {
  MAX_SHADOW_BUNDLE_BYTES,
  MAX_SHADOW_FILES,
  MAX_SHADOW_PATCH_BYTES,
  PgShadowCommitStore,
  readShadowFiles,
  SHADOW_COMMITS_KEPT,
  SHADOW_PATCHES_KEPT,
} from "../../src/core/shadowCommits.js";
import type { ShadowChange, ShadowCommit } from "../../src/core/shadowCommits.js";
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

const PATCH = new TextEncoder().encode("diff --git a/a.ts b/a.ts\n");
const CHANGE: ShadowChange = { files: [{ path: "a.ts", added: 1, deleted: 0 }], patch: PATCH };

let testDb: TestDb;
let shadow: boolean;
let store: PgShadowCommitStore;
const fence = unfenced("the fence has a test of its own (storeFence.dbtest.ts)");
const save = (
  key: string,
  commit: ShadowCommit,
  at: Date,
  change: ShadowChange | null = CHANGE,
): Promise<void> => store.save(key, commit, change, at);
const rows = async (): Promise<unknown[]> =>
  (await testDb.db.query("SELECT thread_key, head_sha FROM shadow_commit ORDER BY 1, 2")).rows;

before(async () => {
  testDb = await openTestDb();
});
after(async () => {
  await testDb.close();
});
beforeEach(async () => {
  await testDb.db.query("TRUNCATE shadow_commit, shadow_patch, thread, job");
  shadow = true;
  store = new PgShadowCommitStore(testDb.db, { isShadow: () => shadow, fence });
});

describe("PgShadowCommitStore", () => {
  it("gives back exactly what was stored, and storing twice changes nothing", async () => {
    await save(KEY, COMMIT, NOW);
    await save(KEY, COMMIT, NOW);
    assert.deepEqual(await store.read(KEY, COMMIT.headSha), COMMIT);
    assert.equal((await rows()).length, 1);
    assert.equal(await store.read(KEY, sha("d")), null);
    assert.equal(await store.read("octo-org/widgets#2", COMMIT.headSha), null);
  });

  it("neither stores nor reads once the repository is live", async () => {
    await save(KEY, COMMIT, NOW);
    shadow = false;
    assert.equal(await store.read(KEY, COMMIT.headSha), null);
    await assert.rejects(save(KEY, { ...COMMIT, headSha: sha("d") }, NOW), /live/u);
    assert.equal((await rows()).length, 1);
    await assert.rejects(testDb.db.query("UPDATE shadow_commit SET shadow = false"), /check/u);
  });

  it("refuses a bundle over the limit and hides a damaged one", async () => {
    const bundle = new Uint8Array(MAX_SHADOW_BUNDLE_BYTES + 1);
    await assert.rejects(save(KEY, { ...COMMIT, bundle }, NOW), RangeError);
    assert.deepEqual(await rows(), []);
    await save(KEY, COMMIT, NOW);
    await testDb.db.query("UPDATE shadow_commit SET bundle = $1", [Buffer.from([9])]);
    assert.equal(await store.read(KEY, COMMIT.headSha), null);
  });

  it("drops the thread's commits on a head that was left, and no other thread's", async () => {
    const other = "octo-org/widgets#2";
    await save(KEY, COMMIT, NOW);
    await save(other, COMMIT, NOW);
    await save(KEY, { ...COMMIT, headSha: sha("d"), parentSha: sha("a") }, NOW);
    assert.equal(
      (await rows()).length,
      3,
      "a second round on the same remote head keeps the first",
    );
    await save(KEY, { ...COMMIT, headSha: sha("e"), remoteSha: sha("f") }, NOW);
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
    await save(other, COMMIT, daysAgo(9));
    const letters = ["a", "b", "c", "d", "e", "f"];
    await job(KEY, "queued", sha("a"));
    await job(KEY, "done", sha("b"));
    for (const [index, letter] of letters.entries()) {
      await save(KEY, { ...COMMIT, headSha: sha(letter) }, daysAgo(6 - index));
    }
    assert.equal(SHADOW_COMMITS_KEPT, 3);
    assert.deepEqual(await heads(), ["a", "d", "e", "f"].map(sha));
    assert.deepEqual(await heads(other), [sha("a")], "another pull request is not touched");
    await testDb.db.query("UPDATE job SET state = 'done', finished_at = now()");
    // Saving an old commit again must not cost it its row at once.
    await save(KEY, { ...COMMIT, headSha: sha("a") }, NOW);
    assert.deepEqual(await heads(), ["a", "d", "e", "f"].map(sha));
    await save(KEY, { ...COMMIT, headSha: sha("0") }, NOW);
    assert.deepEqual(await heads(), ["0", "e", "f"].map(sha));
  });

  it("goes when the pull request is seen closed, and only then", async () => {
    const threads = new PgThreadStore(testDb.db, { fence });
    const other = "octo-org/widgets#2";
    for (const key of [KEY, other]) await save(key, COMMIT, NOW);
    await threads.ensure(KEY, "octo-org/widgets", 1);
    await threads.setClosed(KEY, false);
    assert.equal((await rows()).length, 2);
    await threads.setClosed(KEY, true);
    assert.deepEqual(await heads(), []);
    // Seen closed again: a commit stored in between goes as well.
    await save(KEY, COMMIT, NOW);
    await threads.setClosed(KEY, true);
    assert.deepEqual(await heads(), []);
    assert.deepEqual(await heads(other), [sha("a")]);
  });

  it("is removed by retention after its age", async () => {
    await save(KEY, COMMIT, daysAgo(8));
    await save("octo-org/widgets#2", COMMIT, daysAgo(6));
    // Old, but a paused round still waits for it.
    await save("octo-org/widgets#3", COMMIT, daysAgo(8));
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
    await save(KEY, COMMIT, NOW);
    await save(renamed, COMMIT, NOW);
    await threads.ensure(renamed, "octo-org/renamed", 1, "101");
    assert.deepEqual(await rows(), [{ thread_key: renamed, head_sha: sha("a") }]);
  });
});

describe("the patches beside the commits of shadow mode", () => {
  const patches = async (threadKey = KEY): Promise<unknown[]> =>
    (
      await testDb.db.query("SELECT head_sha FROM shadow_patch WHERE thread_key = $1 ORDER BY 1", [
        threadKey,
      ])
    ).rows.map((row) => row["head_sha"]);

  it("are stored whole, with their files", async () => {
    await save(KEY, COMMIT, NOW);
    const { rows: stored } = await testDb.db.query(
      "SELECT parent_sha, remote_sha, files, file_count, patch, sha256, shadow FROM shadow_patch",
    );
    assert.deepEqual(
      stored.map((row) => ({ ...row, patch: new Uint8Array(row["patch"] as Buffer) })),
      [
        {
          ...{ parent_sha: sha("b"), remote_sha: sha("c"), files: CHANGE.files, file_count: 1 },
          ...{ patch: PATCH, sha256: sha256Hex(PATCH), shadow: true },
        },
      ],
    );
  });

  it("say which files changed when the patch is too large, and never cut it", async () => {
    const files = Array.from({ length: MAX_SHADOW_FILES + 1 }, (_, i) => ({
      ...{ path: `f${String(i)}\0`, added: null, deleted: null },
    }));
    await save(KEY, COMMIT, NOW, { files, patch: null });
    const { rows: stored } = await testDb.db.query(
      `SELECT patch, sha256, file_count, jsonb_array_length(files) AS named,
              files->0->>'path' AS first FROM shadow_patch`,
    );
    assert.deepEqual(stored, [
      {
        ...{ patch: null, sha256: null, file_count: MAX_SHADOW_FILES + 1 },
        ...{ named: MAX_SHADOW_FILES, first: "f0\uFFFD" },
      },
    ]);
    const patch = new Uint8Array(MAX_SHADOW_PATCH_BYTES + 1);
    const other = { ...COMMIT, headSha: sha("d") };
    await assert.rejects(save(KEY, other, NOW, { files: [], patch }), RangeError);
    assert.equal((await rows()).length, 1, "the commit is not stored without its patch");
  });

  it("are left out when none could be made, and the commit is stored all the same", async () => {
    await save(KEY, COMMIT, NOW, null);
    assert.deepEqual(await store.read(KEY, COMMIT.headSha), COMMIT);
    assert.deepEqual(await patches(), []);
  });

  it("outlive the commits: a new head, the closing and the age of the bundle", async () => {
    const threads = new PgThreadStore(testDb.db, { fence });
    await threads.ensure(KEY, "octo-org/widgets", 1);
    const letters = ["a", "b", "c", "d"];
    for (const [index, letter] of letters.entries()) {
      const at = { headSha: sha(letter), remoteSha: sha(String(index)) };
      await save(KEY, { ...COMMIT, ...at }, daysAgo(60 - index));
    }
    assert.equal(SHADOW_PATCHES_KEPT, 3);
    assert.deepEqual(await patches(), ["b", "c", "d"].map(sha));
    const db = {
      query: (text: string, values?: unknown[]) => testDb.db.query(text, values as string[]),
    };
    const prune = async (closed: Date | null): Promise<unknown[]> => {
      await testDb.db.query("UPDATE thread SET closed_at = $1", [closed]);
      await runRetention(db, retentionRules(DEFAULT_RETENTION_DAYS), { now: () => NOW });
      return patches();
    };
    await threads.setClosed(KEY, true);
    assert.deepEqual(await rows(), [], "the commits are gone");
    assert.equal((await prune(null)).length, 3, "an open pull request keeps them");
    assert.equal((await prune(daysAgo(13))).length, 3);
    assert.deepEqual(await prune(daysAgo(15)), []);
  });

  it("name every changed file, or say that the list is not whole", async () => {
    const files = (count: number) =>
      Array.from({ length: count }, (_, n) => ({ path: `f${String(n)}`, added: 1, deleted: 0 }));
    const names = (head: string, remote = COMMIT.remoteSha) =>
      readShadowFiles(testDb.db, KEY, head, remote);
    assert.equal(await names(COMMIT.headSha), null, "nothing is stored");
    await save(KEY, COMMIT, NOW, { files: files(2), patch: PATCH });
    assert.deepEqual(await names(COMMIT.headSha), ["f0", "f1"]);
    assert.equal(await names(COMMIT.headSha, sha("d")), null, "it was built on another head");
    const large = { ...COMMIT, headSha: sha("d") };
    await save(KEY, large, NOW, { files: files(MAX_SHADOW_FILES + 1), patch: PATCH });
    assert.equal(await names(large.headSha), null, "the list was cut");
    const bare = { ...COMMIT, headSha: sha("e") };
    await save(KEY, bare, NOW, null);
    assert.equal(await names(bare.headSha), null, "it was stored without a list");
  });

  it("follow a renamed repository", async () => {
    const threads = new PgThreadStore(testDb.db, { fence });
    await threads.ensure(KEY, "octo-org/widgets", 1, "101");
    const renamed = "octo-org/renamed#1";
    for (const key of [KEY, renamed]) await save(key, COMMIT, NOW);
    await save(KEY, { ...COMMIT, headSha: sha("d") }, NOW);
    await threads.ensure(renamed, "octo-org/renamed", 1, "101");
    assert.deepEqual(await patches(), []);
    assert.deepEqual(await patches(renamed), [sha("a"), sha("d")]);
  });
});

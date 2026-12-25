import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import { unfenced } from "../../src/core/ownershipFence.js";
import { DEFAULT_RETENTION_DAYS, retentionRules, runRetention } from "../../src/core/retention.js";
import { PgShadowDecisionStore } from "../../src/core/shadowDecisions.js";
import type { ShadowDecision } from "../../src/core/shadowDecisions.js";
import { PgThreadStore } from "../../src/core/threads.js";
import { openTestDb } from "./support/testDb.js";
import type { TestDb } from "./support/testDb.js";

const KEY = "octo-org/widgets#1";
const sha = (letter: string): string => letter.repeat(40);
const NOW = new Date("2026-01-20T00:00:00Z");
const LATER = new Date("2026-01-20T01:00:00Z");
const WAITING: ShadowDecision = {
  ...{ threadKey: KEY, headSha: sha("a"), commitSha: sha("b"), outcome: "would-merge-if" },
  because: [],
  onlyIf: [{ condition: "external-review", reason: "external-pending", names: ["octo-review"] }],
  review: { source: "internal", commit: sha("a"), verdict: "pass" },
  ...{ external: null, resolvedByFix: 1, notice: null },
};

let testDb: TestDb;
let shadow: boolean;
let store: PgShadowDecisionStore;
const fence = unfenced("the fence has a test of its own (storeFence.dbtest.ts)");
const count = async (): Promise<number> =>
  (await testDb.db.query("SELECT 1 FROM shadow_decision")).rows.length;

before(async () => {
  testDb = await openTestDb();
});
after(async () => {
  await testDb.close();
});
beforeEach(async () => {
  await testDb.db.query("TRUNCATE shadow_decision, thread");
  shadow = true;
  store = new PgShadowDecisionStore(testDb.db, { isShadow: () => shadow, fence });
});

describe("PgShadowDecisionStore", () => {
  it("keeps one row per head; a new decision replaces it and keeps its history in short", async () => {
    assert.equal(await store.record(WAITING, NOW), true);
    assert.equal(await store.record(WAITING, LATER), false, "the same decision is no news");
    assert.deepEqual(await store.read(KEY, sha("a")), {
      ...WAITING,
      ...{ firstAt: NOW, decidedAt: NOW, decisions: 1 },
    });
    const merged: ShadowDecision = { ...WAITING, outcome: "would-merge", onlyIf: [] };
    assert.equal(await store.record(merged, LATER), true);
    assert.deepEqual(await store.read(KEY, sha("a")), {
      ...merged,
      ...{ firstAt: NOW, decidedAt: LATER, decisions: 2 },
    });
    await store.record({ ...WAITING, headSha: sha("c") }, NOW);
    assert.equal(await count(), 2);
    assert.equal(await store.read(KEY, sha("d")), null);
  });

  it("two workers that decide at once leave one row", async () => {
    const other: ShadowDecision = { ...WAITING, outcome: "would-merge", onlyIf: [] };
    const news = await Promise.all([store.record(WAITING, NOW), store.record(other, NOW)]);
    assert.deepEqual(news, [true, true]);
    assert.equal((await store.read(KEY, sha("a")))?.decisions, 2);
  });

  it("stores nothing for a live repository, and the table refuses a live row", async () => {
    shadow = false;
    assert.equal(await store.record(WAITING, NOW), false);
    assert.equal(await count(), 0);
    shadow = true;
    await store.record(WAITING, NOW);
    await assert.rejects(testDb.db.query("UPDATE shadow_decision SET shadow = false"), /check/u);
  });

  it("follows a renamed repository, and the row under the new name stands", async () => {
    const renamed = "octo-org/gadgets#1";
    const threads = new PgThreadStore(testDb.db, { fence });
    await threads.ensure(KEY, "octo-org/widgets", 1, "R_1");
    await store.record(WAITING, NOW);
    await store.record({ ...WAITING, headSha: sha("c") }, NOW);
    await store.record({ ...WAITING, threadKey: renamed, outcome: "would-merge" }, LATER);
    await threads.ensure(renamed, "octo-org/gadgets", 1, "R_1");
    assert.equal((await store.read(renamed, sha("a")))?.outcome, "would-merge");
    assert.equal((await store.read(renamed, sha("c")))?.outcome, "would-merge-if");
    assert.equal(await count(), 2);
  });

  it("is removed by retention with the effects, by its last decision, long after the closing", async () => {
    const old = new Date(NOW.getTime() - 181 * 86_400_000);
    await testDb.db.query(
      "INSERT INTO thread (thread_key, repo, pr, closed_at) VALUES ($1, 'octo-org/widgets', 1, $2)",
      [KEY, old],
    );
    await store.record(WAITING, old);
    await store.record({ ...WAITING, headSha: sha("c") }, old);
    await store.record({ ...WAITING, headSha: sha("c"), outcome: "would-merge" }, NOW);
    const rules = retentionRules(DEFAULT_RETENTION_DAYS).filter(
      ({ table }) => table === "shadow_decision",
    );
    const db = {
      query: (text: string, values?: unknown[]) => testDb.db.query(text, values as string[]),
    };
    const [result] = await runRetention(db, rules, { now: () => NOW });
    assert.deepEqual([result?.rows, result?.status], [1, "done"]);
    assert.equal(await store.read(KEY, sha("a")), null);
  });
});

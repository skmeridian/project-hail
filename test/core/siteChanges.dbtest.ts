import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import { DEFAULT_RETENTION_DAYS, retentionRules, runRetention } from "../../src/core/retention.js";
import type { SqlParam } from "../../src/core/db.js";
import { PgSiteChangeStore } from "../../src/core/siteChanges.js";
import type { Moved } from "../../src/core/siteChanges.js";
import { readSiteTree, resetSiteTree } from "../../src/core/siteTree.js";
import { unfenced } from "../../src/core/ownershipFence.js";
import { PgThreadStore } from "../../src/core/threads.js";
import { PgMergeLineStore } from "../../src/pipeline/stores/index.js";
import { openTestDb } from "./support/testDb.js";
import type { TestDb } from "./support/testDb.js";

let testDb: TestDb;
let store: PgSiteChangeStore;
const retentionDb = {
  query: async (text: string, values: unknown[] = []) => {
    const params = values.map((value): SqlParam => {
      if (
        typeof value === "string" ||
        typeof value === "number" ||
        typeof value === "boolean" ||
        value === null ||
        value instanceof Date ||
        value instanceof Uint8Array
      )
        return value;
      throw new TypeError("unexpected retention query parameter");
    });
    const result = await testDb.db.query(text, params);
    return { rows: result.rows, rowCount: result.rowCount };
  },
};
before(async () => {
  testDb = await openTestDb();
});
after(async () => {
  await testDb.close();
});
beforeEach(async () => {
  await testDb.db.query("TRUNCATE site_change, runtime_config, build_item, thread, effect CASCADE");
  store = new PgSiteChangeStore(testDb.db);
});

const fence = unfenced("store tests without an owner");
const idOf = (n: number): string => `123e4567-e89b-42d3-a456-${String(n).padStart(12, "0")}`;
const NEXT = { kind: "next", position: null } as const;
const place = (position: number) => ({ kind: "position", position }) as const;
const issueAt = (issue: number, seen: Moved["seen"], to: Moved["to"]) => ({
  issue: { forge: "github", repoId: "order-repo", number: issue },
  ...{ seen, to },
});
const addIssue = (issue: number, state = "waiting") =>
  testDb.db.query(
    `INSERT INTO build_item (forge, repo_id, repo, issue, state)
     VALUES ('github', 'order-repo', 'octo-org/widgets', $1, $2)`,
    [issue, state],
  );
const lines = async () =>
  (
    await testDb.db.query(
      `SELECT issue, order_kind, order_position, ordered_by, ordered_at IS NOT NULL AS dated, revision
         FROM build_item ORDER BY issue`,
    )
  ).rows.map((row) => Object.values(row));

describe("moving issues in the line", () => {
  it("moves all of them, keeps their revision, and can give the automatic place back", async () => {
    await addIssue(1, "building");
    await addIssue(2);
    await store.keep(idOf(1), "{}", "sig");
    const moved = [issueAt(2, null, place(3)), issueAt(1, null, NEXT)];
    const move = { account: "1001", moved };
    assert.deepEqual(await store.applyOrder(idOf(1), move), { wake: [] });
    assert.deepEqual(await lines(), [
      [1, "next", null, "1001", true, 0],
      [2, "position", 3, "1001", true, 0],
    ]);
    assert.equal((await store.settled(new Date(0)))[0]?.state, "applied");
    await store.keep(idOf(2), "{}", "sig");
    const back = { account: "2002", moved: [issueAt(2, place(3), null)] };
    assert.deepEqual(await store.applyOrder(idOf(2), back), { wake: [] });
    assert.deepEqual((await lines())[1], [2, null, null, null, false, 0]);
  });

  it("changes nothing when one issue is gone, finished or moved by somebody else", async () => {
    await addIssue(1);
    await addIssue(2, "done");
    await store.keep(idOf(1), "{}", "sig");
    const first = issueAt(1, null, NEXT);
    const move = (...moved: Moved[]) => store.applyOrder(idOf(1), { account: "1001", moved });
    assert.equal(await move(first, issueAt(9, null, NEXT)), "not-found");
    assert.equal(await move(first, issueAt(2, null, NEXT)), "finished");
    assert.equal(await move(issueAt(1, place(1), NEXT)), "changed-meanwhile");
    assert.deepEqual((await lines())[0], [1, null, null, null, false, 0]);
    assert.equal((await store.waiting(5)).length, 1);
  });

  it("moves a pull request and names those of its line, which have to look again", async () => {
    const key = (number: number, repo = "widgets") => `octo-org/${repo}#${String(number)}`;
    const lineOf = new PgMergeLineStore(testDb.db, { fence });
    const threads = new PgThreadStore(testDb.db, { fence });
    const all = [key(1), key(2), key(3), key(4, "gadgets"), key(5)];
    for (const threadKey of all) {
      const [repo = "", number] = threadKey.split("#");
      await threads.ensure(threadKey, repo, Number(number));
      if (threadKey !== key(5))
        await lineOf.join(threadKey, { base: "main", head: "aaa", paths: null });
    }
    await testDb.db.query("UPDATE thread SET head_sha = 'aaa'");
    await testDb.db.query("UPDATE thread SET closed_at = now() WHERE pr = 3");
    await store.keep(idOf(1), "{}", "sig");
    const move = (threadKey: string) =>
      store.applyOrder(idOf(1), {
        account: "1001",
        moved: [{ threadKey, seen: null, to: { kind: "not-now", position: null } }],
      });
    assert.equal(await move(key(3)), "finished");
    assert.equal(await move(key(9)), "not-found");
    // Number 5 is in no line, and it still has to look: it may be free to go now.
    const wake = [1, 2, 5].map((number) => ({ threadKey: key(number), head: "aaa" }));
    assert.deepEqual(await move(key(5)), { wake });
    assert.deepEqual([await lineOf.notNow(key(5)), await lineOf.notNow(key(1))], [true, false]);
  });

  it("lets one of two people win who move the same issue at once, and applies nothing twice", async () => {
    await addIssue(1);
    for (const n of [1, 2]) await store.keep(idOf(n), "{}", "sig");
    const move = (n: number, to: Moved["to"]) =>
      store.applyOrder(idOf(n), { account: String(n), moved: [issueAt(1, null, to)] });
    const both = await Promise.all([move(1, NEXT), move(2, place(4))]);
    const winner = both.findIndex((result) => typeof result === "object") + 1;
    assert.deepEqual([both[2 - winner], winner > 0], ["changed-meanwhile", true]);
    assert.equal((await lines())[0]?.[3], String(winner));
    const seen = winner === 1 ? NEXT : place(4);
    const again = { account: "1001", moved: [issueAt(1, seen, null)] };
    assert.equal(await store.applyOrder(idOf(winner), again), "settled");
    assert.equal((await lines())[0]?.[3], String(winner));
  });
});

describe("PgSiteChangeStore", () => {
  it("keeps each id once, enforces the waiting cap, orders rows, and settles only waiting rows", async () => {
    assert.equal(await store.keep("123e4567-e89b-42d3-a456-426614174000", "{}", "sig"), true);
    assert.equal(
      await store.keep("123e4567-e89b-42d3-a456-426614174000", "different", "sig"),
      false,
    );
    assert.deepEqual(
      (await store.waiting(20)).map(({ id }) => id),
      ["123e4567-e89b-42d3-a456-426614174000"],
    );
    const id = "123e4567-e89b-42d3-a456-426614174000";
    assert.equal(
      await testDb.db.transaction((tx) =>
        store.settle(tx, id, {
          state: "applied",
          reason: null,
          account: "1001",
          appliedRevision: 5,
        }),
      ),
      true,
    );
    assert.equal(
      await testDb.db.transaction((tx) =>
        store.settle(tx, id, {
          state: "refused",
          reason: "shape",
          account: null,
          appliedRevision: null,
        }),
      ),
      false,
    );
    assert.equal((await store.settled(new Date(0)))[0]?.appliedRevision, 5);
    for (let index = 0; index < 200; index += 1) {
      const next = `123e4567-e89b-42d3-a456-${String(index).padStart(12, "0")}`;
      await store.keep(next, "{}", "sig");
    }
    assert.equal(await store.keep("123e4567-e89b-42d3-a456-999999999999", "{}", "sig"), false);
    assert.equal((await store.waiting(500)).length, 200);
  });

  it("expires waiting rows after seven days and settled rows with the audit retention", async () => {
    await store.keep("123e4567-e89b-42d3-a456-426614174000", "{}", "sig");
    const audit = retentionRules(DEFAULT_RETENTION_DAYS).find(
      (rule) => rule.table === "site_change" && rule.where?.includes("<>") === true,
    );
    const waiting = retentionRules(DEFAULT_RETENTION_DAYS).find(
      (rule) => rule.table === "site_change" && rule.where === "state = 'waiting'",
    );
    assert.equal(audit?.keepDays, DEFAULT_RETENTION_DAYS.audit);
    assert.equal(waiting?.keepDays, 7);
    await testDb.db.query("UPDATE site_change SET received_at = now() - interval '8 days'");
    await runRetention(retentionDb, retentionRules(DEFAULT_RETENTION_DAYS));
    assert.equal((await testDb.db.query("SELECT id FROM site_change")).rows.length, 0);
  });

  it("writes the tree and settlement once, and refuses a revision changed by reset", async () => {
    const id = "123e4567-e89b-42d3-a456-426614174001";
    await store.keep(id, "{}", "sig");
    const change = {
      repo: "octo-org/widgets",
      path: "build.attempts",
      value: 2,
      by: "1001",
      at: "2031-01-02T12:00:00.000Z",
      until: null,
    };
    assert.equal(await store.apply(id, { revision: 0, account: "1001", changes: [change] }), 1);
    assert.equal(
      await store.apply(id, { revision: 0, account: "1001", changes: [change] }),
      "changed-meanwhile",
    );
    const again = { revision: 1, account: "1001", changes: [change] };
    assert.equal(await store.apply(id, again), "settled");
    const tree = await readSiteTree(testDb.db);
    assert.deepEqual(tree, { state: "tree", tree: { revision: 1, changes: [change] } });
    assert.equal((await store.settled(new Date(0)))[0]?.appliedRevision, 1);
    const second = "123e4567-e89b-42d3-a456-426614174002";
    await store.keep(second, "{}", "sig");
    await resetSiteTree(testDb.db, "1001");
    assert.equal(
      await store.apply(second, { revision: 1, account: "1001", changes: [change] }),
      "changed-meanwhile",
    );
    assert.equal(await store.turnDown(second, "changed-meanwhile", "1001"), true);
  });
});

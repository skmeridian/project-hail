import assert from "node:assert/strict";

import type { BuildItemStore } from "../../src/core/buildItems.js";

const key = { forge: "github", repo: "octo-org/widgets", issue: 7 };
const hash = "ab".repeat(32);
const renewed = "cd".repeat(32);
const commit = "a".repeat(40);
const base = "c".repeat(40);
const planDigest = "b".repeat(64);

/** The contract both stores share, including one winner of two overlapping moves. */
export async function runBuildItemContract(store: BuildItemStore): Promise<void> {
  const optedAt = new Date("2026-12-01T00:00:00.000Z");
  assert.equal(await store.get(key), null);
  assert.equal(
    await store.insert({
      ...key,
      state: "waiting",
      reason: "labelled",
      optedBy: "alice",
      optedAt,
      textHash: hash,
    }),
    true,
  );
  assert.equal(await store.insert({ ...key, state: "planning" }), false);
  const row = await store.get(key);
  assert.equal(row?.state, "waiting");
  assert.equal(row?.optedBy, "alice");
  assert.equal(row?.textHash, hash);
  assert.equal(row?.revision, 0);
  assert.equal(row?.parentIssue, null);
  assert.equal(row?.order, null);
  assert.equal(row?.failure, null);
  assert.equal(row?.optedAt?.getTime(), optedAt.getTime());

  const [left, right] = await Promise.all([
    store.compareAndSet(key, "waiting", 0, "planning"),
    store.compareAndSet(key, "waiting", 0, "building"),
  ]);
  assert.equal(Number(left) + Number(right), 1);
  const moved = await store.get(key);
  assert.ok(moved !== null);
  assert.ok(moved.state === "planning" || moved.state === "building");
  assert.equal(moved.revision, 1);

  assert.equal(
    await store.compareAndSet(key, moved.state, moved.revision, "opening", {
      branch: "hail/issue-7",
      marker: "<!-- hail-build:7 -->",
      reason: null,
      plan: { note: "widgets" },
      pullNumber: 9,
    }),
    true,
  );
  const opening = await store.get(key);
  assert.equal(opening?.state, "opening");
  assert.equal(opening?.revision, 2);
  assert.equal(opening?.reason, null);
  assert.equal(opening?.optedBy, "alice");
  assert.equal(opening?.pullNumber, 9);
  assert.deepEqual(opening?.plan, { note: "widgets" });

  await assert.rejects(
    store.compareAndSet(key, "opening", opening?.revision ?? 0, "opening", { branch: null }),
    TypeError,
  );
  assert.equal((await store.get(key))?.branch, "hail/issue-7");
  assert.equal(await store.compareAndSet(key, "waiting", 0, "done"), false);
  assert.equal(
    await store.compareAndSet(key, "opening", 2, "open", { attempts: 1, pullState: "open" }),
    true,
  );
  const open = await store.get(key);
  assert.equal(open?.state, "open");
  assert.equal(open?.revision, 3);
  assert.equal(open?.pullNumber, 9);
  assert.equal(open?.pullState, "open");
  assert.equal(open?.attempts, 1);
  assert.ok(open !== null && open.updatedAt.getTime() >= open.createdAt.getTime());
  assert.equal(
    await store.compareAndSet(key, "open", open.revision, "open", { textHash: renewed }),
    true,
  );
  assert.equal((await store.get(key))?.textHash, renewed);
  assert.equal((await store.get(key))?.revision, 4);

  const ordered = { ...key, issue: 11 };
  const at = new Date("2026-12-02T00:00:00.000Z");
  assert.equal(await store.insert({ ...ordered, state: "waiting" }), true);
  const [keptOrder, movedState] = await Promise.all([
    store.compareAndSet(ordered, "waiting", 0, "waiting", {
      order: { kind: "next", position: null, by: "alice", at },
    }),
    store.compareAndSet(ordered, "waiting", 0, "planning"),
  ]);
  assert.equal(Number(keptOrder) + Number(movedState), 1);
  const after = await store.get(ordered);
  assert.ok(after !== null);
  assert.equal(after.revision, 1);
  assert.equal(await store.compareAndSet(ordered, after.state, 0, "done"), false);
  if (keptOrder) {
    assert.equal(after.state, "waiting");
    assert.equal(after.order?.kind, "next");
    assert.equal(after.order?.by, "alice");
    assert.equal(await store.compareAndSet(ordered, "waiting", after.revision, "planning"), true);
  } else {
    assert.equal(after.state, "planning");
    assert.equal(after.order, null);
    assert.equal(
      await store.compareAndSet(ordered, "planning", after.revision, "planning", {
        order: { kind: "next", position: null, by: "alice", at },
      }),
      true,
    );
  }
  const retried = await store.get(ordered);
  assert.equal(retried?.state, "planning");
  assert.equal(retried?.order?.kind, "next");
  assert.equal(retried?.order?.at.getTime(), at.getTime());
  assert.equal(retried?.revision, 2);

  const part = { ...key, issue: 12 };
  assert.equal(
    await store.insert({
      ...part,
      state: "waiting",
      parentIssue: 7,
      part: 2,
      waitsFor: 3,
      held: "needs-person",
      failure: { reason: "tests-failed", run: 2 },
      completion: "partial",
      placeWaitAt: at,
      result: { commit, planDigest, base },
      resultAt: at,
    }),
    true,
  );
  const first = { ...key, issue: 13 };
  assert.equal(
    await store.insert({ ...first, state: "done", parentIssue: 7, part: 1, pullState: "merged" }),
    true,
  );
  const parts = await store.parts(key, 7);
  assert.deepEqual(
    parts.map((item) => item.issue),
    [13, 12],
  );
  assert.equal(parts[1]?.waitsFor, 3);
  assert.equal(parts[1]?.held, "needs-person");
  assert.deepEqual(parts[1]?.failure, { reason: "tests-failed", run: 2 });
  assert.equal(parts[1]?.completion, "partial");
  assert.equal(parts[1]?.placeWaitAt?.getTime(), at.getTime());
  assert.deepEqual(parts[1]?.result, { commit, planDigest, base });
  assert.equal(parts[1]?.resultAt?.getTime(), at.getTime());
  const flying = await store.inFlight(key);
  assert.deepEqual(
    flying.map((item) => item.issue),
    [7],
  );

  const other = { ...key, issue: 8 };
  await assert.rejects(store.insert({ ...other, state: "opening" }), TypeError);
  await assert.rejects(store.insert({ ...other, state: "waiting", textHash: "nope" }), TypeError);
  await assert.rejects(store.insert({ ...other, state: "waiting", parentIssue: 7 }), TypeError);
  assert.equal(await store.get(other), null);
}

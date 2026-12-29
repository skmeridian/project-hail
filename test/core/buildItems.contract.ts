import assert from "node:assert/strict";

import { MAX_RESULT_FACTS_BYTES, nextBuildRound } from "../../src/core/buildItems.js";
import type { BuildItemStore } from "../../src/core/buildItems.js";

const key = { forge: "github", repoId: "repo-42", repo: "octo-org/widgets", issue: 7 };
const hash = "ab".repeat(32);
const renewed = "cd".repeat(32);
const commit = "a".repeat(40);
const base = "c".repeat(40);
const planDigest = "b".repeat(64);

/** The contract both stores share, including one winner of two overlapping moves. */
export async function runBuildItemContract(store: BuildItemStore): Promise<void> {
  const optedAt = new Date("2026-12-01T00:00:00.000Z");
  assert.equal(await store.get(key), null);
  assert.deepEqual(
    await store.insert({
      ...key,
      state: "waiting",
      reason: "labelled",
      optedBy: "alice",
      optedAt,
      textHash: hash,
      textHashAt: optedAt,
      issueState: "open",
      issueReadAt: optedAt,
      questionCommentId: "123",
      questionAt: optedAt,
      notices: [{ reason: "not-ready", round: 1 }],
      nextTryAt: optedAt,
      pullHistory: [8],
      round: 2,
    }),
    { outcome: "inserted" },
  );
  assert.deepEqual(await store.insert({ ...key, state: "waiting" }), { outcome: "issue-exists" });
  const row = await store.get(key);
  assert.equal(row?.state, "waiting");
  assert.equal(row?.optedBy, "alice");
  assert.equal(row?.textHash, hash);
  assert.equal(row?.textHashAt?.getTime(), optedAt.getTime());
  assert.equal(row?.round, 2);
  assert.deepEqual(row?.pullHistory, [8]);
  assert.equal(row?.questionCommentId, "123");
  assert.deepEqual(row?.notices, [{ reason: "not-ready", round: 1 }]);
  assert.equal(row?.nextTryAt?.getTime(), optedAt.getTime());
  assert.equal(row?.issueState, "open");
  assert.equal(row?.issueReadAt?.getTime(), optedAt.getTime());
  assert.equal(row?.revision, 0);
  assert.equal(row?.parentIssue, null);
  assert.equal(row?.order, null);
  assert.equal(row?.failure, null);
  assert.equal(row?.optedAt?.getTime(), optedAt.getTime());
  assert.deepEqual(
    (await store.list(key)).map(({ issue }) => issue),
    [key.issue],
  );
  const sameRepoSecond = { ...key, issue: 70 };
  const sameRepoThird = { ...key, issue: 71 };
  assert.deepEqual(await store.insert({ ...sameRepoSecond, state: "waiting" }), {
    outcome: "inserted",
  });
  assert.deepEqual(await store.insert({ ...sameRepoThird, state: "waiting" }), {
    outcome: "inserted",
  });
  assert.deepEqual(
    (await store.list(key)).map(({ issue }) => issue),
    [7, 70, 71],
  );
  const buildRepo = { ...key, repoId: "repo-77" };
  const buildOther = { ...buildRepo, issue: 8 };
  assert.deepEqual(await store.insert({ ...buildRepo, state: "waiting" }), { outcome: "inserted" });
  assert.deepEqual(await store.insert({ ...buildOther, state: "waiting" }), {
    outcome: "inserted",
  });
  assert.equal(await store.compareAndSet(buildRepo, "waiting", 0, "planning"), true);
  assert.equal(await store.compareAndSet(buildRepo, "planning", 1, "building"), true);
  assert.equal(await store.compareAndSet(buildOther, "waiting", 0, "planning"), false);

  const namedPull = { ...key, issue: 708, pullNumber: 906 };
  const sameNumberOtherRepo = { ...namedPull, repoId: "repo-99", repo: "octo-org/other" };
  assert.deepEqual(await store.insert({ ...namedPull, state: "open" }), { outcome: "inserted" });
  assert.deepEqual(await store.insert({ ...sameNumberOtherRepo, state: "open" }), {
    outcome: "inserted",
  });
  assert.deepEqual(
    (await store.byPullNumber("github", 906)).map(({ repoId, issue }) => ({ repoId, issue })),
    [
      { repoId: "repo-42", issue: 708 },
      { repoId: "repo-99", issue: 708 },
    ],
  );

  const [left, right] = await Promise.all([
    store.compareAndSet(key, "waiting", 0, "planning"),
    store.compareAndSet(key, "waiting", 0, "building"),
  ]);
  assert.equal(Number(left) + Number(right), 1);
  const moved = await store.get(key);
  assert.ok(moved !== null);
  assert.ok(moved.state === "planning" || moved.state === "building");
  assert.equal(moved.revision, 1);

  // Planning is exclusive per immutable repository id, not across repositories.
  const second = { ...key, repoId: "repo-44", issue: 70 };
  const third = { ...key, repoId: "repo-44", issue: 71 };
  const independent = { ...key, repoId: "repo-43", issue: 7 };
  assert.deepEqual(await store.insert({ ...second, state: "waiting" }), { outcome: "inserted" });
  assert.deepEqual(await store.insert({ ...third, state: "waiting" }), { outcome: "inserted" });
  assert.deepEqual(await store.insert({ ...independent, state: "waiting" }), {
    outcome: "inserted",
  });
  const contenders = await Promise.all([
    store.compareAndSet(second, "waiting", 0, "planning"),
    store.compareAndSet(third, "waiting", 0, "planning"),
  ]);
  assert.equal(Number(contenders[0]) + Number(contenders[1]), 1);
  // The refused one has not moved, which is how a caller tells a taken slot from a late answer.
  const refused = await store.get(contenders[0] === true ? third : second);
  assert.deepEqual([refused?.state, refused?.revision], ["waiting", 0]);
  await assert.rejects(store.insert({ ...key, issue: 72, state: "planning" }), TypeError);
  assert.equal(await store.compareAndSet(independent, "waiting", 0, "planning"), true);
  assert.equal(
    await store.compareAndSet(key, "waiting", 0, "ready", { plan: { late: true } }),
    false,
  );

  assert.deepEqual(
    await store.compareAndSet(key, moved.state, moved.revision, "opening", {
      branch: "hail/issue-7",
      marker: "<!-- hail-build:7 -->",
      reason: null,
      plan: { note: "widgets" },
      planNumber: 2,
      planDigest,
      planBase: base,
      ruling: { outcome: "build" },
      acceptedCommentId: "124",
      acceptedTextDigest: renewed,
      parts: [{ number: 1, round: 1, issue: null, created: false, linked: false, done: false }],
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
  assert.equal(opening?.planNumber, 2);
  assert.equal(opening?.planDigest, planDigest);
  assert.equal(opening?.planBase, base);
  assert.deepEqual(opening?.ruling, { outcome: "build" });
  for (const patch of [{ planDigest: "c".repeat(64) }, { planNumber: 1 }]) {
    await assert.rejects(
      store.compareAndSet(key, "opening", opening?.revision ?? 0, "opening", patch),
      TypeError,
    );
  }
  assert.equal(opening?.acceptedCommentId, "124");
  assert.equal(opening?.acceptedTextDigest, renewed);
  assert.deepEqual(opening?.parts, [
    { number: 1, round: 1, issue: null, created: false, linked: false, done: false },
  ]);

  await assert.rejects(
    store.compareAndSet(key, "opening", opening?.revision ?? 0, "opening", { branch: null }),
    TypeError,
  );
  assert.equal((await store.get(key))?.branch, "hail/issue-7");
  assert.equal(await store.compareAndSet(key, "waiting", 0, "done"), false);
  assert.deepEqual(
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
  assert.deepEqual(
    await store.compareAndSet(key, "open", open.revision, "open", { textHash: renewed }),
    true,
  );
  assert.equal((await store.get(key))?.textHash, renewed);
  assert.equal((await store.get(key))?.revision, 4);
  await assert.rejects(
    store.compareAndSet(key, "open", 4, "open", { questionAt: null }),
    TypeError,
  );

  const ordered = { ...key, issue: 11 };
  const at = new Date("2026-12-02T00:00:00.000Z");
  assert.deepEqual(await store.insert({ ...ordered, state: "waiting" }), { outcome: "inserted" });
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
  assert.deepEqual(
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
    { outcome: "inserted" },
  );
  const first = { ...key, issue: 13 };
  assert.deepEqual(
    await store.insert({ ...first, state: "done", parentIssue: 7, part: 1, pullState: "merged" }),
    { outcome: "inserted" },
  );
  const duplicatePart = { ...key, issue: 14 };
  assert.deepEqual(
    await store.insert({ ...duplicatePart, state: "waiting", parentIssue: 7, part: 1 }),
    { outcome: "part-exists", issue: 13 },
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
  const before = await store.begun(key.forge);
  assert.ok(before.every(({ state }) => state === "open"));
  const begun = { ...key, issue: 15 };
  await store.insert({ ...begun, state: "opening", branch: "hail/issue-15", marker: "m" });
  assert.deepEqual(
    (await store.begun(key.forge)).filter(({ state }) => state === "opening").map((r) => r.issue),
    [15],
  );
  assert.deepEqual(await store.begun("elsewhere"), []);
  // One that ended on the code host is still followed while it has a next look.
  const ended = { ...key, issue: 16, state: "stopped", branch: "hail/issue-16" } as const;
  await store.insert({ ...ended, nextTryAt: at });
  await store.insert({ ...ended, issue: 17, branch: "hail/issue-17" });
  assert.deepEqual(
    (await store.begun(key.forge)).filter(({ state }) => state === "stopped").map((r) => r.issue),
    [16],
  );

  const last = parts[1];
  assert.ok(last);
  assert.equal(
    await store.compareAndSet(last, last.state, last.revision, "waiting", nextBuildRound(last)),
    true,
  );
  const again = await store.get(last);
  assert.equal(again?.round, last.round + 1);
  for (const field of [
    "result",
    "resultAt",
    "completion",
    "failure",
    "branch",
    "marker",
  ] as const) {
    assert.equal(again[field], null, field);
  }
  assert.equal(again.placeWaitAt, null);
  assert.equal(again.held, "needs-person", "a person's hold outlives a round");

  // Two answers that could not be used, and whose turn the newest question took.
  const memory = {
    badAnswers: 2,
    planTurn: { of: "alpha", at },
    turnsBegun: 2,
    runsLost: 1,
    replans: 2,
    buildTurn: { of: "beta", at },
    buildBase: "c".repeat(64),
    uncheckedSince: at,
    uncheckedTries: 4,
    resultFacts: {
      summary: "Changed a widget.",
      leftOut: ["docs/guide.md"],
      tests: [{ file: "src/widget.test.ts", name: "updates widgets" }],
      proof: null,
      holds: [],
      rules: ["size-limit"],
    },
  };
  assert.equal(
    await store.compareAndSet(last, again.state, again.revision, "waiting", memory),
    true,
  );
  const asked = await store.get(last);
  assert.equal(asked?.turnsBegun, 2);
  assert.equal(asked?.runsLost, 1);
  assert.equal(asked?.replans, 2);
  assert.deepEqual(asked?.buildTurn, memory.buildTurn);
  assert.equal(asked?.buildBase, memory.buildBase);
  assert.deepEqual([asked?.uncheckedSince, asked?.uncheckedTries], [at, 4]);
  assert.deepEqual(asked?.resultFacts, memory.resultFacts);
  await assert.rejects(
    store.compareAndSet(last, "waiting", asked?.revision ?? 0, "waiting", {
      resultFacts: {
        summary: "x".repeat(MAX_RESULT_FACTS_BYTES),
        leftOut: [],
        tests: [],
        proof: null,
        holds: [],
        rules: [],
      },
    }),
    TypeError,
  );
  assert.ok(asked);
  const fresh = nextBuildRound(asked);
  assert.equal(await store.compareAndSet(last, "waiting", asked.revision, "waiting", fresh), true);
  const later = await store.get(last);
  assert.deepEqual([later?.badAnswers, later?.planTurn], [0, memory.planTurn]);
  assert.deepEqual(
    [
      later?.uncheckedSince,
      later?.uncheckedTries,
      later?.buildBase,
      later?.turnsBegun,
      later?.runsLost,
      later?.replans,
      later?.buildTurn,
      later?.resultFacts,
    ],
    [null, 0, null, 0, 0, 0, null, null],
  );
  // What Postgres would refuse is refused by every store.
  for (const change of ["a\0b", "a\ud800b"]) {
    const plan = { plan: { change } };
    const write = store.compareAndSet(last, "waiting", later?.revision ?? 0, "waiting", plan);
    await assert.rejects(write, TypeError);
  }

  const other = { ...key, issue: 8 };
  await assert.rejects(store.insert({ ...other, state: "opening" }), TypeError);
  await assert.rejects(store.insert({ ...other, state: "waiting", textHash: "nope" }), TypeError);
  await assert.rejects(store.insert({ ...other, state: "waiting", parentIssue: 7 }), TypeError);
  assert.equal(await store.get(other), null);

  const remembered = { forge: "github", repoId: "repo-55", repo: "octo-org/gadgets", issue: 30 };
  assert.deepEqual(await store.insert({ ...remembered, state: "waiting" }), {
    outcome: "inserted",
  });
  const renamed = { ...remembered, repo: "octo-org/widgets" };
  assert.deepEqual(await store.insert({ ...renamed, state: "waiting" }), {
    outcome: "issue-exists",
  });
  assert.equal((await store.get(renamed))?.repo, "octo-org/gadgets");
  assert.equal(await store.compareAndSet(renamed, "waiting", 0, "planning"), true);
  assert.equal(await store.compareAndSet(remembered, "waiting", 0, "building"), false);
  assert.equal((await store.get(renamed))?.repo, "octo-org/widgets");
  assert.equal(await store.get({ ...remembered, repoId: "repo-99" }), null);
  assert.equal(await store.get({ ...renamed, forge: "another-host" }), null);
}

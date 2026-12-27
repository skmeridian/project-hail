import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { OutcomeWithFollowUps } from "../../../src/core/followUps.js";
import { createFixHandler } from "../../../src/pipeline/handlers/fix.js";
import { externalFindingId } from "../../../src/pipeline/handlers/fixWork.js";
import { QUEUE_FAILURE_ELSEWHERE_EFFECT } from "../../../src/pipeline/handlers/queueElsewhere.js";
import { verdictDetail } from "../../../src/pipeline/handlers/reviewPrompt.js";
import { ON_MAIN } from "../../fakes/reviewedBase.js";
import { BASE_MERGE } from "./agentFakes.js";
import { THREAD, answer, followUpKinds, world } from "./support.js";
import type { World } from "./support.js";

const FIX = "c".repeat(40);
/** The queue's commit, the commit it was built on, and the newest tip of the base. */
const [BATCH, PARENT, TIP] = ["1", "2", "3"].map((digit) => digit.repeat(40)) as [
  string,
  string,
  string,
];

/**
 * A pull request that passed its review and that the merge queue of another
 * program threw out: a check failed on a commit built on `PARENT`.
 */
async function removed(): Promise<World & { readonly removalAt: string }> {
  const w = world({ stages: { internal: "off", external: "off" } });
  assert.ok(w.harness.settings !== null);
  w.harness.settings = { ...w.harness.settings, clearCheck: "hail/clear" };
  const head = w.head();
  await w.verdicts.record({
    ...{ threadKey: THREAD, headSha: head, source: "internal", verdict: "pass", cycle: 1 },
    detail: { ...verdictDetail("Fine.", [], false), ...ON_MAIN },
  });
  const removalAt = w.clock.now().toISOString();
  const kind = QUEUE_FAILURE_ELSEWHERE_EFFECT;
  await w.effects.reserve(THREAD, kind, head, head);
  await w.effects.confirm(THREAD, kind, head, {
    ...{ batchSha: BATCH, removalAt, checks: [{ name: "heavy" }] },
    ...{ tried: false, told: false },
  });
  w.host.noteCommit(w.pr.repo, BATCH, [PARENT]);
  w.fixCheckouts.onBase = { kind: "merged", baseSha: TIP };
  w.fixCheckouts.contained = [PARENT];
  return Object.assign(w, { removalAt });
}

const run = (w: World): Promise<OutcomeWithFollowUps> =>
  createFixHandler(w.deps)(w.context("run.fixer", { source: "queue", headSha: w.head() }));

const failure = async (w: World) =>
  (await w.effects.get(THREAD, QUEUE_FAILURE_ELSEWHERE_EFFECT, w.head()))?.detail;

/** The fixer's answer from the commit its prompt names. */
const says = (removalAt: string, disposition: object) =>
  answer(() => ({
    ...{ summary: "Done.", startHead: BASE_MERGE, commits: [FIX], evidence: [], threadReplies: [] },
    dispositions: [
      {
        finding: externalFindingId({ source: "check", id: `heavy@${removalAt}` }),
        ...disposition,
      },
    ],
  }));

describe("a failure of the merge queue is worked on at the newest base", () => {
  it("sends the merge of the base and the fix in one push, both recorded as Hail's own", async () => {
    const w = await removed();
    const before = w.head();
    w.agents.script(says(w.removalAt, { kind: "fixed", sha: FIX }));
    const outcome = await run(w);
    assert.equal(outcome.reason, "fix-pushed");
    assert.deepEqual(followUpKinds(outcome), ["run.merge"]);
    assert.equal(w.fixCheckouts.acquired.length, 1, "one checkout for the look and the round");
    assert.equal(w.fixCheckouts.acquired[0]?.onNewestBase, true);
    assert.equal(w.fixCheckouts.released, 1);
    const prompt = w.agents.calls[0]?.request.prompt ?? "";
    assert.ok(prompt.includes(BASE_MERGE), "the fixer is told where it starts");
    assert.ok(prompt.includes(TIP), "and what was merged");
    const author = await w.effects.get(THREAD, "fix-author", w.head());
    assert.deepEqual(author?.detail?.["commits"], [w.head(), BASE_MERGE]);
    assert.equal(author.detail["startHead"], before);
    const counted = await w.effects.list("queue-repair", { threadKey: THREAD });
    assert.deepEqual(
      counted.map(({ key }) => key),
      [before],
      "a round that ran counts as a repair of that commit",
    );
  });

  it("pushes nothing when the fixer changed nothing, and leaves the person to the look", async () => {
    const w = await removed();
    const before = w.head();
    w.fixCheckouts.pushOutcome = { kind: "nothing-to-push", head: before };
    w.agents.script(
      says(w.removalAt, { kind: "deferred", note: "It passes here.", tracking: "none" }),
    );
    const outcome = await run(w);
    assert.equal(outcome.reason, "findings-open");
    assert.deepEqual(followUpKinds(outcome), ["run.review-check"]);
    assert.equal(w.head(), before);
    assert.deepEqual(
      [(await failure(w))?.["tried"], (await failure(w))?.["base"]],
      [true, "newest"],
    );
  });

  it("is not over while the fixer runs once more after a run without a usable answer", async () => {
    const w = await removed();
    // The run and its repair hand back nothing that can be read, twice.
    w.agents.script(...Array.from({ length: 4 }, () => () => ({ finalMessage: "No idea." })));
    const first = await run(w);
    assert.equal(first.reason, "fix-unusable-retry");
    assert.deepEqual(followUpKinds(first), ["run.fixer"]);
    assert.equal((await failure(w))?.["tried"], false, "nobody is told between the two runs");
    const second = await run(w);
    assert.ok(followUpKinds(second).includes("run.notice"));
    assert.equal((await failure(w))?.["told"], true);
  });

  it("waits while the base does not have the commit the queue built on, and pays for nothing", async () => {
    const w = await removed();
    w.fixCheckouts.contained = [];
    const first = await run(w);
    assert.equal(first.reason, "queue-base-behind");
    const [again] = first.followUps ?? [];
    assert.equal(again?.kind, "run.fixer");
    assert.equal(again.availableAt?.getTime(), w.clock.now().getTime() + 120_000);
    assert.equal((await failure(w))?.["tried"], false, "it has not been tried yet");
    assert.equal(w.agents.calls.length, 0);
    assert.equal(w.budget.reserved.length, 0);
    assert.equal(w.fixCheckouts.released, 1);

    // The pull request ahead was thrown out as well: that commit never lands.
    w.clock.advance(30 * 60_000);
    const last = await run(w);
    assert.equal(last.reason, "findings-open");
    assert.deepEqual(followUpKinds(last), ["run.review-check"]);
    assert.equal((await failure(w))?.["tried"], true);
    assert.equal(w.agents.calls.length, 0);
    assert.equal(w.fixCheckouts.released, 2);
  });

  it("leaves a conflict with the newest base to the gate, however late the job runs", async () => {
    const w = await removed();
    // The agent was paused, or no worker ran: the removal is long ago.
    w.clock.advance(3 * 60 * 60_000);
    w.fixCheckouts.onBase = { kind: "conflict", baseSha: TIP };
    const outcome = await run(w);
    assert.equal(outcome.reason, "queue-base-conflict");
    // The fixer stays queued: without it every look would start another one at once.
    assert.deepEqual(followUpKinds(outcome), ["run.merge", "run.fixer"]);
    assert.ok(outcome.followUps?.[1]?.availableAt !== undefined);
    assert.equal((await failure(w))?.["tried"], false);
    w.clock.advance(30 * 60_000);
    assert.deepEqual(followUpKinds(await run(w)), ["run.review-check"]);
    assert.deepEqual(
      [(await failure(w))?.["tried"], (await failure(w))?.["base"]],
      [true, "conflict"],
    );
    assert.equal(w.agents.calls.length, 0);
    assert.equal(w.fixCheckouts.released, 2);
  });

  it("stays at the pull request's own head where the host may not merge the base", async () => {
    const w = await removed();
    assert.ok(w.agent.fixSettings !== null);
    w.agent.fixSettings = { ...w.agent.fixSettings, mergesBase: false };
    const finding = externalFindingId({ source: "check", id: `heavy@${w.removalAt}` });
    w.agents.script(
      answer((request) => ({
        ...{ summary: "Done.", startHead: request.headSha, commits: [FIX] },
        ...{ evidence: [], threadReplies: [] },
        dispositions: [{ finding, kind: "fixed", sha: FIX }],
      })),
    );
    assert.equal((await run(w)).reason, "fix-pushed");
    assert.equal(w.fixCheckouts.acquired[0]?.onNewestBase, undefined);
  });

  it("stops at the limit of repairs over the life of the pull request, and counts a commit once", async () => {
    const w = await removed();
    await w.effects.record(THREAD, "queue-repair", "7".repeat(40));
    // The same commit again: a retry, or a job that died.
    await w.effects.record(THREAD, "queue-repair", w.head());
    w.agents.script(says(w.removalAt, { kind: "fixed", sha: FIX }));
    assert.equal((await run(w)).reason, "fix-pushed");

    const spent = await removed();
    for (const digit of ["7", "8"]) {
      await spent.effects.record(THREAD, "queue-repair", digit.repeat(40));
    }
    const outcome = await run(spent);
    assert.deepEqual(followUpKinds(outcome), ["run.review-check"], "the look tells a person");
    assert.deepEqual(
      [(await failure(spent))?.["tried"], (await failure(spent))?.["base"]],
      [true, "limit"],
    );
    assert.equal(spent.agents.calls.length + spent.fixCheckouts.acquired.length, 0);
  });

  it("does not count a round that only waits", async () => {
    const w = await removed();
    w.fixCheckouts.contained = [];
    await run(w);
    assert.deepEqual(await w.effects.list("queue-repair", { threadKey: THREAD }), []);
  });

  it("gives the checkout back when the budget refuses the round, and counts no repair", async () => {
    const w = await removed();
    w.budget.refuse = true;
    assert.equal((await run(w)).reason, "budget-exhausted");
    assert.deepEqual(await w.effects.list("queue-repair", { threadKey: THREAD }), []);
    assert.equal(w.fixCheckouts.released, 1);
    assert.equal(w.agents.calls.length, 0);
  });
});

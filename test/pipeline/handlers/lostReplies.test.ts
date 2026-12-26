import assert from "node:assert/strict";
import { test } from "node:test";

import { createFixHandler } from "../../../src/pipeline/handlers/fix.js";
import { renderThreadReply } from "../../../src/pipeline/handlers/fixAfter.js";
import { FIX_ANSWER_EFFECT } from "../../../src/pipeline/handlers/fixRecovery.js";
import { decideAfterError } from "../../../src/core/retry.js";
import { LeaseLostError } from "../../../src/core/types.js";
import { HostError, isHostError } from "../../../src/forge/types.js";
import type { Actor } from "../../../src/forge/types.js";
import { externalReviewHandler } from "../../../src/pipeline/handlers/externalReview.js";
import { createReviewHandler } from "../../../src/pipeline/handlers/review.js";
import { openStage } from "../../../src/pipeline/handlers/stageKit.js";
import type { StageDeps } from "../../../src/pipeline/handlers/stageKit.js";
import { createNativeReviewReviewer } from "../../../src/reviewers/nativeReview.js";
import { createReviewerRegistry } from "../../../src/reviewers/registry.js";
import { MONA } from "./harness.js";
import { answer, fakeRunner, followUpKinds, listReviewer, THREAD, world } from "./support.js";
import type { World } from "./support.js";

const COMMIT = "c".repeat(40);
const review = (w: World) => createReviewHandler(w.deps)(w.context("run.internal-review"));
const fix = (w: World) => createFixHandler(w.deps)(w.context("run.fixer"));
const verdict = (kind: "pass" | "changes") =>
  answer((request) => ({
    verdict: kind,
    head: request.headSha,
    summary: "Read.",
    findings:
      kind === "pass"
        ? []
        : [
            {
              id: "F1",
              severity: "MAJOR",
              title: "Off by one",
              body: "Fix it.",
              category: "correctness",
            },
          ],
  }));

/** A reviewed pull request with two open threads and a scripted fix that answers both. */
async function reviewed(
  first: Actor = MONA,
  trusted?: string,
): Promise<{ w: World; threads: readonly [string, string] }> {
  const w = world({ runners: [fakeRunner("alpha"), fakeRunner("beta")] });
  if (trusted !== undefined) listReviewer(w, trusted);
  const threads = [
    w.host.addThread(w.pr, { author: first }).id,
    w.host.addThread(w.pr, { author: MONA }).id,
  ] as const;
  w.agents.script(verdict("changes"));
  await review(w);
  w.agents.script(
    answer((request) => ({
      summary: "Fixed the bound.",
      startHead: request.headSha,
      commits: [COMMIT],
      dispositions: ["F1", ...threads].map((finding) => ({
        ...{ finding, kind: "fixed", sha: COMMIT, test: "test/widget.test.ts", testName: "counts" },
      })),
      evidence: [],
      threadReplies: threads.map((threadId) => ({
        ...{ threadId, body: `Done in ${threadId}.`, resolves: true },
      })),
    })),
  );
  return { w, threads };
}

/** The same, with the worker killed right after the push arrived. */
async function crashed(
  ...by: Parameters<typeof reviewed>
): Promise<Awaited<ReturnType<typeof reviewed>>> {
  const made = await reviewed(...by);
  const { w } = made;
  w.fixCheckouts.onPushed = (head) => {
    w.host.pushHead(w.pr, head);
    throw new Error("the worker was killed");
  };
  await assert.rejects(fix(w), /killed/u);
  assert.deepEqual(replies(w), [0, 0]);
  return made;
}
const replies = (w: World): number[] =>
  w.host.peekThreads(w.pr).map((thread) => thread.replies.length);
const summaries = (w: World): string[] =>
  w.posted().filter((body) => body.includes("Fix pushed as"));

for (const [name, job] of [
  ["the retried fix job", fix],
  ["the review of the pushed head", review],
] as const) {
  test(`${name} posts the replies and the summary a crash lost, once`, async () => {
    const { w } = await crashed();
    w.agents.script(verdict("pass"));
    await job(w);
    assert.deepEqual(replies(w), [1, 1]);
    assert.equal(summaries(w).length, 1);
    assert.match(summaries(w)[0] ?? "", /F1: claimed fixed, infra-error/u);
    const [thread] = w.host.peekThreads(w.pr);
    assert.match(thread?.replies[0]?.body ?? "", /^\*\*Hail:\*\*/u, "not a canonical answer");
    assert.equal(thread?.resolved, false, "nothing was measured, so nothing is resolved");

    await fix(w);
    await review(w);
    assert.deepEqual(replies(w), [1, 1]);
    assert.equal(summaries(w).length, 1);
  });
}

test("a review whose comment may be lost comes back without a new run and keeps its last try", async () => {
  const w = world({ runners: [fakeRunner("alpha"), fakeRunner("beta")] });
  w.agents.script(verdict("pass"));
  w.host.fail("comments.post", "transient", { times: 1 });
  await assert.rejects(review(w), (error) => isHostError(error, "transient"));
  const error: unknown = await review(w).catch((thrown: unknown) => thrown);
  const input = { attempt: 2, agentStep: true, createdAt: w.clock.now(), now: w.clock.now() };
  assert.equal(decideAfterError(error, input).action, "requeue");
  w.clock.advance(30_000);
  await review(w);
  assert.equal(w.posted().length, 1);
  assert.equal(w.agents.calls.length, 1);
});

const READER = { login: "second-reader", id: "5150" };

test("a recovered reply goes only to a thread the fixer could read and may read now", async () => {
  // Not shown to the fixer. That its author is trusted by now does not change what the fixer saw.
  const unseen = await crashed(READER);
  listReviewer(unseen.w, READER.id);
  await fix(unseen.w);
  assert.deepEqual(replies(unseen.w), [0, 1]);

  // Shown to the fixer, but its author is no longer trusted.
  const { w } = await crashed(READER, READER.id);
  listReviewer(w, "somebody-else");
  await fix(w);
  assert.deepEqual(replies(w), [0, 1]);
  assert.equal(summaries(w).length, 1, "the summary is posted all the same");
});

test("a reply that arrived before the crash is found by its marker and not repeated", async () => {
  const { w, threads } = await crashed();
  const [first] = threads;
  const head = w.head();
  const settings = w.agent.settings;
  assert.ok(settings !== null);
  const marks = { markerNamespace: "hail", commandTags: [] };
  const body = renderThreadReply({ threadId: first, body: "Done." }, null, head, marks);
  await w.host.threads.reply(w.pr, first, body);
  w.effects.seed(THREAD, "thread-reply", `${head}:${first}`, "attempted", head);
  await fix(w);
  assert.deepEqual(replies(w), [1, 1]);
});

for (const arrived of [true, false]) {
  const what = arrived ? "shows late is not written again" : "never got is written once more";
  test(`a reply that the code host ${what}, and the fix job neither runs nor pushes again`, async () => {
    const { w, threads } = await reviewed();
    const head = w.head();
    w.host.fail("threads.reply", "transient", { times: 1 });
    await assert.rejects(fix(w), (error) => isHostError(error, "transient"));
    const pushed = w.head();
    assert.notEqual(pushed, head);
    const work = () => [
      w.agents.calls.length,
      w.fixCheckouts.calls.filter((call) => call.startsWith("push")).length,
      w.head(),
    ];
    const before = work();

    // One empty read is no proof. The job comes back without spending a try of the recovery.
    for (let look = 0; look < 3; look += 1) {
      await assert.rejects(fix(w), { name: "PostUnsettledError", retryClass: "paused" });
    }
    assert.deepEqual(replies(w), [0, 0]);
    if (arrived) {
      const marks = { markerNamespace: "hail", commandTags: [] };
      const body = renderThreadReply({ threadId: threads[0], body: "Done." }, null, pushed, marks);
      await w.host.threads.reply(w.pr, threads[0], body);
    }
    w.clock.advance(30_000);
    await fix(w);
    assert.deepEqual(replies(w), [1, 1]);
    assert.equal(summaries(w).length, 1);
    assert.deepEqual(work(), before);
    assert.ok(!w.log.names().includes("fix.answer.given-up"));
  });
}

/** External review only: one thread of the reviewer, a fix that answers it, and a crash after the push. */
async function crashedExternalOnly() {
  const w = world({ stages: { internal: "off", external: "required" } });
  listReviewer(w, READER.id);
  const thread = w.host.addThread(w.pr, { author: READER });
  await w.verdicts.record({
    ...{ threadKey: THREAD, headSha: w.head(), source: "second-reader", verdict: "changes" },
    ...{ cycle: 0, detail: { findings: [{ source: "thread", id: thread.id }] } },
  });
  w.agents.script(
    answer((request) => ({
      ...{ summary: "Fixed.", startHead: request.headSha, commits: [COMMIT], evidence: [] },
      dispositions: [{ finding: thread.id, kind: "fixed", sha: COMMIT }],
      threadReplies: [{ threadId: thread.id, body: "Done.", resolves: true }],
    })),
  );
  w.fixCheckouts.onPushed = (head) => {
    w.host.pushHead(w.pr, head);
    throw new Error("the worker was killed");
  };
  await assert.rejects(fix(w), /killed/u);
  assert.deepEqual(replies(w), [0]);
  return w;
}

test("external review only: the approval finds the lost replies posted, once, before the merge", async () => {
  const w = await crashedExternalOnly();
  const reviewer = createNativeReviewReviewer({
    ...{ kind: "native-review", id: "second-reader", unresolvedThreads: false },
    users: [{ ...READER, bot: false }],
    policy: {
      ...{ maxSummonsPerHead: 1, silenceMinutes: 0, summonIdentity: "bot" },
      ...{ autoReviewsOnPush: true, allowTimeBoundApproval: false },
    },
  });
  w.host.addReview(w.pr, { author: READER, state: "approved", commit: w.head() });
  const stage: StageDeps = {
    ...w.deps,
    verdicts: w.verdicts,
    externalReview: () => ({
      chain: { mode: "all", reviewers: [reviewer.id] },
      reviewers: createReviewerRegistry([reviewer]),
      waitMs: 60_000,
    }),
  };
  const approved = await externalReviewHandler(stage)(w.context("run.external-review"));
  assert.deepEqual(followUpKinds(approved), ["run.merge"]);
  assert.deepEqual(replies(w), [1]);
  assert.equal(summaries(w).length, 1);

  await openStage(w.deps, w.context("run.merge"), "gate.skipped");
  assert.deepEqual(replies(w), [1], "the gate does not repeat them");
  assert.equal(summaries(w).length, 1);
});

test("the gate posts them when it is the first job at the head, and only with consent", async () => {
  const w = await crashedExternalOnly();
  await openStage(w.deps, w.context("run.merge"), "gate.skipped");
  assert.deepEqual(replies(w), [1]);
  assert.equal(summaries(w).length, 1);

  const silent = await crashedExternalOnly();
  silent.revokeConsent();
  await openStage(silent.deps, silent.context("run.merge"), "gate.skipped");
  assert.deepEqual([replies(silent), summaries(silent)], [[0], []]);
});

test("nothing is posted without consent", async () => {
  const { w } = await crashed();
  w.host.editPr(w.pr, { labels: [] });
  await fix(w);
  assert.deepEqual(replies(w), [0, 0]);
  assert.deepEqual(summaries(w), []);
});

test("a finished round is not posted again, and its resolved threads stay resolved", async () => {
  const { w } = await reviewed();
  await fix(w);
  assert.equal(summaries(w).length, 1);
  w.agents.script(verdict("pass"));
  await review(w);
  assert.deepEqual(replies(w), [1, 1]);
  assert.equal(summaries(w).length, 1);
  assert.ok(w.host.peekThreads(w.pr).every((thread) => thread.resolved));
});

test("a record that cannot be read holds back the replies, not the review", async () => {
  const w = world();
  await w.effects.reserve(THREAD, FIX_ANSWER_EFFECT, w.head());
  await w.effects.confirm(THREAD, FIX_ANSWER_EFFECT, w.head(), { summary: 7 });
  w.agents.script(verdict("pass"));
  assert.equal((await review(w)).reason, "review-pass");
  assert.deepEqual(summaries(w), []);
});

const ended = (w: World): unknown =>
  w.effects.all().find(({ kind }) => kind === "fix-answer-ended")?.detail?.["reason"];
const gaveUp = (w: World): string[] =>
  w.posted().filter((body) => body.includes("could not be posted in full"));

test("a summary the code host refuses for good is not tried again, and the stage goes on", async () => {
  const { w } = await crashed();
  w.host.fail("comments.post", "forbidden", { times: 2 });
  const posts = () => w.host.callsTo("comments.post").length;
  const before = posts();
  w.agents.script(verdict("pass"));
  await openStage(w.deps, w.context("run.merge"), "gate.skipped");
  assert.equal(ended(w), "refused");
  assert.equal(posts() - before, 2, "the summary, then the notice about it");
  await openStage(w.deps, w.context("run.merge"), "gate.skipped");
  assert.equal(posts() - before, 2, "neither is tried again");

  assert.equal((await review(w)).reason, "review-pass");
  assert.deepEqual(summaries(w), []);
});

test("threads that cannot be read hold the recovery back once, then the stage goes on", async () => {
  const { w } = await crashed();
  w.host.fail("threads.list", "transient", { times: 2 });
  const lists = () => w.host.callsTo("threads.list").length;
  const open = () => openStage(w.deps, w.context("run.merge"), "gate.skipped");
  await assert.rejects(open(), HostError);
  assert.equal(ended(w), undefined, "the first failure is a retry");
  assert.deepEqual(gaveUp(w), []);

  assert.ok("pull" in (await open()), "the second lets the stage start");
  assert.equal(ended(w), "failed-again");
  assert.equal(gaveUp(w).length, 1);
  const before = lists();
  await open();
  assert.equal(lists(), before);
  assert.equal(gaveUp(w).length, 1);

  // Nothing stands for an answer: neither on the threads nor in the ledger.
  assert.deepEqual(replies(w), [0, 0]);
  assert.ok(w.host.peekThreads(w.pr).every((thread) => !thread.resolved));
  const kinds = w.effects.all().map(({ kind }) => kind);
  assert.ok(!kinds.includes("thread-reply") && !kinds.includes("thread-resolve"));
});

test("a lost lease, a stopping worker and a rate limit end the job and give nothing up", async () => {
  const { w } = await crashed();
  const stop = new AbortController();
  const gate = { ...w.context("run.merge"), signal: stop.signal };
  for (let i = 0; i < 3; i += 1) {
    w.host.fail("threads.list", new LeaseLostError(), { times: 1 });
    await assert.rejects(openStage(w.deps, gate, "gate.skipped"), LeaseLostError);
    w.host.rateLimit("threads.list", new Date(w.clock.now().getTime() + 60_000), { times: 1 });
    await assert.rejects(openStage(w.deps, gate, "gate.skipped"), { retryClass: "rate-limited" });
  }
  stop.abort();
  for (const kind of ["transient", "transient", "forbidden"] as const) {
    w.host.fail("threads.list", kind, { times: 1 });
    await assert.rejects(openStage(w.deps, gate, "gate.skipped"), HostError);
  }
  assert.deepEqual([ended(w), gaveUp(w)], [undefined, []]);

  await fix(w);
  assert.deepEqual(replies(w), [1, 1], "the next job posts everything");
  assert.equal(summaries(w).length, 1);
});

test("a read error that passes costs one retry, and everything is posted", async () => {
  const { w } = await crashed();
  w.host.fail("threads.list", "transient", { times: 1 });
  await assert.rejects(fix(w), HostError);
  await fix(w);
  assert.deepEqual(replies(w), [1, 1]);
  assert.equal(summaries(w).length, 1);
  assert.deepEqual([ended(w), gaveUp(w)], [undefined, []]);
});

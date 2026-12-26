import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { PrActivity } from "../../../src/reviewers/types.js";
import { answersSince, BASE_SEEN_EFFECT } from "../../../src/pipeline/handlers/baseSeen.js";
import { TERMINAL_NOTICE_EFFECT } from "../../../src/pipeline/handlers/common.js";
import { createCommentSummonedReviewer } from "../../../src/reviewers/commentSummoned.js";
import { createReviewerRegistry } from "../../../src/reviewers/registry.js";

import { createHarness } from "./harness.js";
import { createStageHarness } from "./stageHarness.js";

const MINUTE = 60_000;
const HELPER = { login: "review-helper[bot]", id: "9001", isBot: true };
const SUMMON_TEXT = "/review-helper review";
const FILES = [
  { path: "src/widget.ts", status: "modified", additions: 1, deletions: 0, patch: "+const b = 2;" },
] as const;

/** A required external reviewer that is asked by comment, once for each commit. */
function scene() {
  const h = createStageHarness({ stages: { internal: "off", external: "required" } });
  h.gateConfig = { ...h.gateConfig, externalReview: "required" };
  const reviewer = createCommentSummonedReviewer({
    ...{ kind: "comment-summoned", id: "helper" },
    actors: [{ id: HELPER.id, login: HELPER.login, bot: true }],
    summon: { comment: SUMMON_TEXT, marker: "hidden" },
    approved: { in: ["comment"], match: "looks good", commit: "commit ([0-9a-f]{7,40})" },
    changes: { unresolvedThreads: true, changesRequestedReviews: true },
    declined: [],
    policy: {
      ...{ maxSummonsPerHead: 1, silenceMinutes: 60, summonIdentity: "bot" },
      ...{ autoReviewsOnPush: false, allowTimeBoundApproval: false },
    },
  });
  h.setup = {
    chain: { mode: "all", reviewers: ["helper"] },
    reviewers: createReviewerRegistry([reviewer]),
    waitMs: 600 * MINUTE,
  };
  const pr = h.addOptedInPr();
  h.host.setFiles(pr.ref, FILES, { diff: "+own part" });
  const target = { kind: "pr" as const, ...pr.ref };
  const run = async (kind: "run.external-review" | "run.merge" | "pr.edited") => {
    await h.store.supersedeQueued(h.threadKey(pr.ref), "test");
    const { job, queued } = await h.run(h.jobFor(kind, pr.ref, { headSha: pr.headSha }));
    return { reason: job.outcome?.reason, queued: queued.map((next) => next.kind) };
  };
  return {
    ...{ h, pr, run, key: h.threadKey(pr.ref) },
    review: () => run("run.external-review"),
    approve: () => {
      h.clock.advance(MINUTE);
      h.host.addComment(target, HELPER, `looks good at commit ${pr.headSha}`);
      h.clock.advance(MINUTE);
    },
    /** Points the pull request at `branch`, where it would change `diff`. */
    retarget: (branch: string, diff: string) => {
      h.host.editPr(pr.ref, { baseBranch: branch });
      h.host.setFiles(pr.ref, FILES, { diff });
      h.clock.advance(MINUTE);
    },
    asked: () =>
      h.host.peekComments(target).filter(({ body }) => body.startsWith(SUMMON_TEXT)).length,
  };
}

describe("a pull request that is pointed at another base branch", () => {
  it("is asked about again: the external answer from before does not count", async () => {
    const s = scene();
    await s.review();
    s.approve();
    assert.equal((await s.review()).reason, "external-approved");

    s.retarget("release", "+own part\n+the parent's part");
    const over = await s.review();
    assert.deepEqual([over.reason, over.queued], ["base-changed", ["run.measure"]]);
    assert.equal(s.asked(), 1, "nobody is asked before the thread started over");

    assert.equal((await s.review()).reason, "external-waiting");
    assert.equal(s.asked(), 2);
    assert.equal((await s.review()).reason, "external-waiting");
    assert.equal(s.asked(), 2, "asked once for the new base");
    s.approve();
    assert.equal((await s.review()).reason, "external-approved");
  });

  it("keeps every answer when it would change the very same there", async () => {
    const s = scene();
    await s.review();
    s.approve();
    await s.review();
    s.retarget("release", "+own part");
    assert.equal((await s.review()).reason, "base-changed");
    assert.equal((await s.review()).reason, "external-approved");
    assert.equal(s.asked(), 1);
  });

  it("does not count as the same when the diff cannot be read, and is still handled", async () => {
    const s = scene();
    await s.review();
    s.approve();
    await s.review();
    s.retarget("release", "+own part");
    s.h.host.fail("prs.diff", "transient");
    assert.equal((await s.review()).reason, "base-changed");
    assert.equal((await s.review()).reason, "external-waiting");
  });

  it("is not merged by a gate that sees the change before anybody noted it", async () => {
    const s = scene();
    await s.review();
    s.approve();
    await s.review();
    assert.equal((await s.run("run.merge")).reason, "gate-pass");
    s.retarget("release", "+own part\n+the parent's part");
    const gate = await s.run("run.merge");
    assert.notEqual(gate.reason, "gate-pass");
  });

  it("answers recorded before the base was written down do not count", async () => {
    const s = scene();
    await s.review();
    s.approve();
    await s.review();
    await s.h.effects.clearHead(s.key, BASE_SEEN_EFFECT, s.pr.headSha);
    s.h.host.editPr(s.pr.ref, { title: "Another title" });
    assert.equal((await s.review()).reason, "base-changed");
    assert.equal((await s.review()).reason, "external-waiting");
  });

  it("starts over at the same commit, once, although a notice had ended it there", async () => {
    const h = createHarness();
    const pr = h.addOptedInPr();
    const key = h.threadKey(pr.ref);
    const event = async () => {
      await h.store.supersedeQueued(key, "test");
      const { queued } = await h.run(h.jobFor("pr.edited", pr.ref));
      return queued.map(({ kind }) => kind);
    };
    assert.deepEqual(await event(), ["run.internal-review"]);
    await h.effects.reserve(key, TERMINAL_NOTICE_EFFECT, pr.headSha, pr.headSha);
    await h.effects.confirm(key, TERMINAL_NOTICE_EFFECT, pr.headSha, {});
    assert.deepEqual(await event(), [], "the notice carries it");
    h.host.editPr(pr.ref, { baseBranch: "release" });
    assert.deepEqual(await event(), ["run.internal-review"]);
    assert.equal(await h.effects.has(key, TERMINAL_NOTICE_EFFECT, pr.headSha), false);
  });
});

it("an answer counts by its time, a check by its start, and an open thread always", () => {
  const at = (minute: number): string => new Date(minute * MINUTE).toISOString();
  const author = HELPER;
  const activity: PrActivity = {
    head: "a".repeat(40),
    comments: [
      { id: "old", author, body: "", createdAt: at(5) },
      { id: "new", author, body: "", createdAt: at(6) },
      { id: "edited", author, body: "", createdAt: at(1), updatedAt: at(6) },
    ],
    reviews: [
      { id: "old", author, body: "", state: "approved", submittedAt: at(4) },
      { id: "new", author, body: "", state: "approved", submittedAt: at(7) },
    ],
    threads: [{ id: "t1", resolved: false, replies: [] } as unknown as PrActivity["threads"][0]],
    checks: [
      { name: "ended later", status: "completed", startedAt: at(4), completedAt: at(8) },
      { name: "new", status: "completed", startedAt: at(6), completedAt: at(8) },
      { name: "no time", status: "completed" },
    ],
    requestedReviewers: [],
  };
  assert.equal(answersSince(activity, null), activity);
  const left = answersSince(activity, { since: at(5), noted: at(5) });
  assert.deepEqual(
    left.comments.map(({ id }) => id),
    ["new", "edited"],
  );
  assert.deepEqual(
    left.reviews.map(({ id }) => id),
    ["new"],
  );
  assert.deepEqual(
    left.checks.map(({ name }) => name),
    ["new"],
  );
  assert.equal(left.threads.length, 1);
});

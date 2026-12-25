import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { Job, JobKind } from "../../../src/core/types.js";
import type { PullRequest, Target } from "../../../src/forge/types.js";
import { SUMMON_EFFECT } from "../../../src/pipeline/handlers/externalChain.js";
import { UNANSWERED_STEP } from "../../../src/pipeline/limits/roundSteps.js";
import { createCommentSummonedReviewer } from "../../../src/reviewers/commentSummoned.js";
import { createReviewerRegistry } from "../../../src/reviewers/registry.js";
import type { ExternalReviewer, ReviewerChain } from "../../../src/reviewers/types.js";
import type { RunReport } from "./harness.js";
import { createStageHarness } from "./stageHarness.js";
import type { StageHarness } from "./stageHarness.js";

const MINUTE = 60_000;
const HELPER = { login: "review-helper[bot]", id: "9001", isBot: true };
const SECOND = { login: "second-helper[bot]", id: "9002", isBot: true };
/** The account of another live bot that asks the reviewer on the same pull request. */
const OTHER_BOT = { login: "other-bot[bot]", id: "8001", isBot: true };

function reviewer(id: string, actor: typeof HELPER): ExternalReviewer {
  return createCommentSummonedReviewer({
    kind: "comment-summoned",
    id,
    actors: [{ id: actor.id, login: actor.login, bot: true }],
    summon: { comment: `/${id} review`, marker: "hidden" },
    approved: { in: ["comment"], match: "looks good", commit: "commit ([0-9a-f]{7,40})" },
    changes: { unresolvedThreads: true, changesRequestedReviews: true, match: "found issues" },
    declined: [{ match: "usage limit", reason: "the usage limit is reached", retryable: false }],
    policy: {
      maxSummonsPerHead: 2,
      silenceMinutes: 20,
      summonIdentity: "bot",
      autoReviewsOnPush: false,
      allowTimeBoundApproval: false,
    },
  });
}

interface Scene {
  readonly h: StageHarness;
  readonly pr: PullRequest;
  readonly target: Target;
  readonly key: string;
  run(): Promise<RunReport>;
}

/** A pull request in shadow mode whose external stage asks the reviewers of `chain`. */
function scene(chain: ReviewerChain = { mode: "all", reviewers: ["helper"] }): Scene {
  const h = createStageHarness({ stages: { internal: "off", external: "required" } });
  h.setup = {
    chain,
    reviewers: createReviewerRegistry([reviewer("helper", HELPER), reviewer("second", SECOND)]),
    waitMs: 120 * MINUTE,
  };
  h.mode = "shadow";
  const pr = h.addOptedInPr();
  return {
    ...{ h, pr, target: { kind: "pr", ...pr.ref }, key: h.threadKey(pr.ref) },
    run: () => h.run(h.jobFor("run.external-review", pr.ref, { headSha: pr.headSha })),
  };
}

const kinds = (queued: readonly Job[]): JobKind[] => queued.map((job) => job.kind);
const good = (s: Scene): string => `looks good at commit ${s.pr.headSha}`;

/** Runs until the overall limit is over and the notice is recorded. */
async function pastTheLimit(s: Scene): Promise<Job> {
  await s.run();
  s.h.clock.advance(121 * MINUTE);
  const { queued } = await s.run();
  assert.deepEqual(kinds(queued), ["run.notice"]);
  const [notice] = queued;
  assert.ok(notice);
  const { kind, dedupeKey, payload } = notice;
  await s.h.run({ kind, dedupeKey, payload, threadKey: s.key });
  return notice;
}

describe("run.external-review in shadow mode, where no request is sent", () => {
  it("says once whom it would have asked at which commit, and is never late or asked again", async () => {
    const s = scene();
    const first = await s.run();
    assert.equal(first.job.outcome?.reason, "external-waiting");
    const said = `would have asked helper about commit ${s.pr.headSha.slice(0, 12)}`;
    assert.ok(first.job.outcome.summary?.includes(said), first.job.outcome.summary);
    assert.ok(s.h.events().includes("external.would-ask"));
    const [wait] = await s.h.waits.list(s.key);
    const limit = s.h.clock.now().getTime() + 120 * MINUTE;
    assert.equal(wait?.expiresAt?.getTime(), limit, "no silence is timed, only the overall limit");

    s.h.clock.advance(60 * MINUTE);
    const later = await s.run();
    assert.equal(later.job.outcome?.reason, "external-waiting");
    const second = `helper:${s.pr.headSha}:2`;
    assert.equal(await s.h.effects.get(s.key, SUMMON_EFFECT, second), null, "no second request");
    assert.deepEqual(s.h.host.writes(), []);
  });

  it("takes no refusal of somebody else's request for its own, and spends nothing for it", async () => {
    for (const before of [true, false]) {
      const s = scene();
      if (!before) await s.run();
      s.h.clock.advance(MINUTE);
      s.h.host.addComment(s.target, HELPER, "usage limit reached");
      s.h.clock.advance(60 * MINUTE);
      assert.equal((await s.run()).job.outcome?.reason, "external-waiting");
      assert.equal((await s.run()).job.outcome?.reason, "external-waiting");
      const spent = `${s.pr.headSha}:helper:${s.pr.headSha}:1`;
      assert.equal(await s.h.effects.has(s.key, UNANSWERED_STEP, spent), false);
    }
  });

  it("uses an answer to the other bot's request, whether it came before Hail looked or after", async () => {
    for (const before of [true, false]) {
      const s = scene();
      if (!before) await s.run();
      s.h.host.addComment(s.target, OTHER_BOT, "/helper review");
      s.h.host.addComment(s.target, HELPER, good(s));
      const { job, queued } = await s.run();
      assert.equal(job.outcome?.reason, "external-approved");
      assert.match(job.outcome.summary ?? "", /did not ask helper about commit .*somebody else/u);
      assert.ok(s.h.events().includes("external.unrequested"));
      assert.deepEqual(kinds(queued), ["run.merge"]);
      const [row] = await s.h.verdicts.history(s.key);
      assert.deepEqual([row?.source, row?.verdict, row?.headSha], ["helper", "pass", s.pr.headSha]);
      assert.deepEqual(s.h.host.writes(), []);
    }
  });

  it("does not count an answer for another commit or from another account", async () => {
    const s = scene();
    s.h.host.addComment(s.target, HELPER, `looks good at commit ${"e".repeat(40)}`);
    s.h.host.addComment(s.target, OTHER_BOT, good(s));
    assert.equal((await s.run()).job.outcome?.reason, "external-waiting");
    assert.deepEqual(await s.h.verdicts.history(s.key), []);
  });

  it("lets findings after an approval win, as live does", async () => {
    const s = scene();
    s.h.host.addComment(s.target, HELPER, good(s));
    s.h.clock.advance(MINUTE);
    s.h.host.addComment(s.target, HELPER, `found issues in commit ${s.pr.headSha}`);
    assert.equal((await s.run()).job.outcome?.reason, "external-changes");
  });

  it("records one notice at the limit and still takes an answer that comes after it", async () => {
    const s = scene();
    const notice = await pastTheLimit(s);
    assert.match(JSON.stringify(notice.payload["detail"]), /would have asked helper about commit/u);
    for (let day = 0; day < 3; day += 1) {
      const [wait] = await s.h.waits.list(s.key);
      assert.equal(wait?.followUp?.kind, "run.external-review");
      assert.ok(Number(wait.expiresAt) > s.h.clock.now().getTime(), "it goes on listening");
      s.h.clock.advance(121 * MINUTE);
      assert.deepEqual((await s.run()).queued, [], "one stop is one notice");
    }
    s.h.host.addComment(s.target, HELPER, good(s));
    const { job, queued } = await s.run();
    assert.equal(job.outcome?.reason, "external-approved");
    assert.deepEqual(kinds(queued), ["run.merge"]);
  });

  it("takes the answer of any reviewer that would do live, and names whose it was", async () => {
    const s = scene({ mode: "any", reviewers: ["helper", "second"] });
    s.h.host.addComment(s.target, HELPER, "usage limit reached");
    s.h.host.addComment(s.target, SECOND, good(s));
    const { job } = await s.run();
    assert.equal(job.outcome?.reason, "external-approved");
    assert.match(job.outcome.summary ?? "", /approved by second; Hail did not ask second/u);
    assert.equal((await s.h.verdicts.history(s.key))[0]?.source, "second");
  });

  it("still needs every reviewer of a chain that asks for all of them", async () => {
    const s = scene({ mode: "all", reviewers: ["helper", "second"] });
    s.h.host.addComment(s.target, SECOND, good(s));
    const { job } = await s.run();
    assert.equal(job.outcome?.reason, "external-waiting");
    assert.match(job.outcome.summary ?? "", /would have asked helper about/u);
  });

  it("tells people why an answer did not count, live and in shadow mode, never in its own words", async () => {
    const reason = "the reviewer's approval does not say which commit it covers";
    const answer = "looks good, dear reader";
    const detailOf = ([notice, ...more]: readonly Job[]): string => {
      assert.deepEqual([notice?.kind, more.length], ["run.notice", 0]);
      return JSON.stringify(notice?.payload["detail"]);
    };

    const shadow = scene();
    shadow.h.host.addComment(shadow.target, HELPER, answer);
    await shadow.run();
    assert.ok(shadow.h.events().includes("external.uncounted"), "at once in the log");
    shadow.h.clock.advance(121 * MINUTE);
    const late = detailOf((await shadow.run()).queued);

    const live = scene();
    live.h.mode = "live";
    await live.run();
    for (let request = 1; request < 3; request += 1) {
      live.h.clock.advance(MINUTE);
      live.h.host.addComment(live.target, HELPER, answer);
      live.h.clock.advance(MINUTE);
      const { job, queued } = await live.run();
      const expected = request === 1 ? "external-waiting" : "external-stalled";
      assert.equal(job.outcome?.reason, expected);
      if (request === 2) assert.ok(detailOf(queued).includes(`helper (${reason})`));
    }
    assert.ok(late.includes(`helper: ${reason}`), late);
    assert.ok(!late.includes("dear reader"));
  });

  it("times a request that was sent while the repository was live", async () => {
    const s = scene();
    s.h.mode = "live";
    await s.run();
    s.h.mode = "shadow";
    s.h.clock.advance(21 * MINUTE);
    await s.run();
    assert.ok(await s.h.effects.get(s.key, SUMMON_EFFECT, `helper:${s.pr.headSha}:2`));
  });
});

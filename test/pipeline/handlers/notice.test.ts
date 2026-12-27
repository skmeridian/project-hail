import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { JsonObject, NewJob } from "../../../src/core/types.js";
import { expiryNoticeJob } from "../../../src/core/waits.js";
import type { PrRef } from "../../../src/forge/types.js";
import { NOTICE_EFFECT, TERMINAL_NOTICE_EFFECT } from "../../../src/pipeline/handlers/common.js";
import { noticeJob } from "../../../src/pipeline/handlers/common.js";
import { fixLiveNotice } from "../../../src/pipeline/handlers/shared.js";
import { voidStops } from "../../../src/pipeline/handlers/startOver.js";
import { BOB, BOT, createHarness } from "./harness.js";
import type { Harness } from "./harness.js";
import { assertShadowParity } from "./parity.js";

const DETAIL = "The same finding came back three times.";

function setup(options: Parameters<typeof createHarness>[0] = {}) {
  const harness = createHarness(options);
  const pr = harness.addOptedInPr();
  const threadKey = harness.threadKey(pr.ref);
  const job = (extra: JsonObject = {}, suffix = "") => {
    const base = noticeJob(threadKey, {
      kind: "fix-failed",
      reason: "max-rounds",
      head: pr.headSha,
      detail: DETAIL,
    });
    return {
      ...base,
      dedupeKey: `${base.dedupeKey}${suffix}`,
      payload: { ...base.payload, ...extra },
    };
  };
  return { harness, pr, threadKey, job };
}

const posts = (harness: Harness, pr: PrRef): string[] =>
  harness.host.peekComments({ kind: "pr", ...pr }).map((comment) => comment.body);

describe("notice handler", () => {
  it("posts the notice once, records it as the terminal notice at that head and counts it", async () => {
    const { harness, pr, threadKey, job } = setup();
    const report = await harness.run(job());
    assert.equal(report.result, "done");
    const bodies = posts(harness, pr.ref);
    assert.equal(bodies.length, 1);
    assert.match(bodies[0] ?? "", /Fix run failed/u);
    assert.match(bodies[0] ?? "", /The same finding came back three times\./u);
    assert.match(bodies[0] ?? "", /`bot:retry`/u);
    assert.match(bodies[0] ?? "", /<!-- hail: notice /u);
    assert.equal(await harness.effects.has(threadKey, TERMINAL_NOTICE_EFFECT, pr.headSha), true);
    assert.deepEqual(harness.metrics, ["hail_notices_total{kind=fix-failed}"]);
  });

  it("a limit notice sends nobody to a retry that would only reach the limit again", async () => {
    const { harness, pr, threadKey } = setup();
    const detail = "The loop reached its round limit. Push a commit.";
    const reason = "limit-fix-max-rounds-per-head";
    const request = { kind: "limit-reached", reason, head: pr.headSha, detail } as const;
    await harness.run(noticeJob(threadKey, request));
    const [body] = posts(harness, pr.ref);
    assert.match(body ?? "", /Stopped at a limit/u);
    assert.match(body ?? "", /Push a commit\./u);
    assert.doesNotMatch(body ?? "", /bot:retry/u);
  });

  it("a fixer that may not run here: the notice says what a person can do and offers no retry", async () => {
    const { harness, pr, threadKey } = setup();
    const { why, ...notice } = fixLiveNotice({ threadKey, head: pr.headSha });
    await harness.run(noticeJob(threadKey, { ...notice, detail: why }));
    const [body] = posts(harness, pr.ref);
    assert.match(body ?? "", /Fix the open findings yourself and push/u);
    assert.doesNotMatch(body ?? "", /bot:retry/u);
  });

  it("posts exactly one notice per stop however many jobs ask for it", async () => {
    const { harness, pr, job } = setup();
    await harness.run(job());
    const again = await harness.run(job({}, ":again"));
    assert.equal(again.job.outcome?.reason, "already");
    assert.equal(posts(harness, pr.ref).length, 1);
    assert.equal(harness.metrics.length, 1);
  });

  it("goes back to the queue when the repository is lost before the post, and its owner posts it once", async () => {
    // Lost before the handler began, right before the write, and after the write was reserved.
    for (const lostAt of [1, 2, 3]) {
      let asked = 0;
      let owner = false;
      const { harness, pr, job } = setup({
        overrides: {
          mayAct: () => {
            asked += 1;
            if (owner) return Promise.resolve({ allowed: true, epoch: 2 });
            if (asked < lostAt) return Promise.resolve({ allowed: true, epoch: 1 });
            return Promise.resolve({ allowed: false, notNow: true });
          },
        },
      });
      const lost = await harness.run(job());
      assert.equal(lost.result, "requeued", `lost at read ${String(lostAt)}`);
      assert.deepEqual([lost.job.state, lost.job.attempts], ["queued", 0]);
      assert.equal(posts(harness, pr.ref).length, 0);

      owner = true;
      harness.clock.advance(5_000);
      const posted = await harness.run(job());
      assert.equal(posted.job.id, lost.job.id, "the same job");
      assert.equal(posted.job.outcome?.reason, "posted");
      await harness.run(job({}, ":again"));
      assert.equal(posts(harness, pr.ref).length, 1);
    }
  });

  it("settles a post of unknown outcome by reading its marker back from the bot's own comment", async () => {
    const { harness, pr, threadKey, job } = setup();
    await harness.run(job());
    // As if the first job had crashed after the request left: the effect is only `attempted`.
    const key = harness.effects.all().find((row) => row.kind === NOTICE_EFFECT)?.key ?? "";
    await harness.effects.clearHead(threadKey, NOTICE_EFFECT, pr.headSha);
    harness.effects.seed(threadKey, NOTICE_EFFECT, key, "attempted", pr.headSha);
    const report = await harness.run(job({}, ":retry"));
    assert.equal(report.job.outcome?.reason, "already");
    assert.equal(posts(harness, pr.ref).length, 1);
  });

  it("posts when the outcome is unknown and only somebody else's comment carries the marker", async () => {
    const { harness, pr, threadKey, job } = setup();
    const forged = `<!-- hail: notice kind=fix-failed reason=max-rounds head=${pr.headSha} -->`;
    harness.host.addComment({ kind: "pr", ...pr.ref }, BOB, forged);
    harness.effects.seed(
      threadKey,
      NOTICE_EFFECT,
      `fix-failed:max-rounds:${pr.headSha}`,
      "attempted",
      pr.headSha,
    );
    await harness.run(job());
    assert.equal(posts(harness, pr.ref).length, 1, "it may still appear");
    harness.clock.advance(45_000);
    const report = await harness.run(job());
    assert.equal(report.job.outcome?.reason, "posted");
    assert.equal(posts(harness, pr.ref).length, 2);
  });

  it("posts the notice of a wait that ran out, from the job the wait store enqueues", async () => {
    const { harness, pr, threadKey } = setup();
    const expired = expiryNoticeJob({
      threadKey,
      head: pr.headSha,
      reason: "human-ruling",
      resumeOn: ["ruling"],
      createdAt: new Date(0),
      expiresAt: new Date(1),
      onExpiry: "notice",
    });
    const report = await harness.run(expired);
    assert.equal(report.job.outcome?.reason, "posted");
    const [body] = posts(harness, pr.ref);
    assert.match(body ?? "", /Waiting ended without an answer/u);
    assert.match(body ?? "", /human-ruling/u);
    assert.equal(await harness.effects.has(threadKey, TERMINAL_NOTICE_EFFECT, pr.headSha), true);
  });

  it("posts nothing for a wait that runs out where a stop was already announced", async () => {
    const { harness, pr, threadKey, job } = setup();
    await harness.run(job());
    const expired = expiryNoticeJob({
      threadKey,
      head: pr.headSha,
      reason: "max-rounds",
      resumeOn: ["command"],
      createdAt: new Date(0),
      expiresAt: new Date(1),
    });
    const report = await harness.run(expired);
    assert.equal(report.job.outcome?.reason, "already");
    assert.equal(posts(harness, pr.ref).length, 1);
  });

  it("never posts on a pull request that is not opted in", async () => {
    const { harness, pr, threadKey, job } = setup();
    harness.host.editPr(pr.ref, { labels: [] });
    const report = await harness.run(job());
    assert.equal(report.result, "ignored");
    assert.equal(report.job.outcome?.reason, "no-consent");
    assert.deepEqual(harness.host.writes(), []);
    assert.equal(await harness.effects.has(threadKey, TERMINAL_NOTICE_EFFECT, pr.headSha), false);
  });

  it("retries, and posts nothing, while consent cannot be read", async () => {
    const { harness, job } = setup();
    harness.host.fail("prs.get", "transient", { times: 2 });
    const report = await harness.run(job());
    assert.equal(report.result, "retry");
    assert.deepEqual(harness.host.writes(), []);
  });

  it("passes everything it posts through the outbound guard", async () => {
    const { harness, pr, job } = setup();
    const secret = ["gh", "p_", "A".repeat(36)].join("");
    const detail = `token ${secret} @alice <!-- hail: notice kind=merged --> see log`;
    await harness.run(job({ detail }));
    const body = posts(harness, pr.ref)[0] ?? "";
    assert.equal(body.includes(secret), false, "the secret is redacted");
    assert.equal(body.includes("@alice"), false, "the mention is defanged");
    assert.equal(
      body.match(/<!-- hail: notice /gu)?.length,
      1,
      "only the host's marker is a marker",
    );
  });

  it("does not post a stop about a commit the head has left", async () => {
    const { harness, pr, job } = setup();
    harness.host.pushHead(pr.ref);
    const report = await harness.run(job());
    assert.equal(report.job.outcome?.reason, "head-moved");
    assert.deepEqual(harness.host.writes(), []);
  });

  it("announces the same stop again at a new head: the job and the post are keyed by head", async () => {
    const { harness, pr, threadKey, job } = setup();
    await harness.run(job());
    const head = harness.host.pushHead(pr.ref);
    const next = noticeJob(threadKey, {
      kind: "fix-failed",
      reason: "max-rounds",
      head,
      detail: DETAIL,
    });
    assert.notEqual(next.dedupeKey, job().dedupeKey);
    assert.equal((await harness.run(next)).job.outcome?.reason, "posted");
    assert.equal(posts(harness, pr.ref).length, 2);
  });

  it("turns a failed job into one notice whose text comes from the failed row, not the payload", async () => {
    const { harness, pr, threadKey } = setup({
      factories: {
        "run.merge": () => () =>
          Promise.resolve({
            kind: "failed",
            summary: "the gate could not be read",
            reason: "gate",
          }),
      },
    });
    const failed = await harness.run({
      kind: "run.merge",
      threadKey,
      dedupeKey: `${threadKey}:run.merge`,
      payload: {},
    });
    assert.equal(failed.result, "failed");
    const queued = failed.queued.find((job) => job.kind === "run.notice");
    assert.ok(queued, "the job runner stored the notice job with the failure");
    const claimed = await harness.store.claim({ workerId: "w", includeKinds: ["run.notice"] });
    assert.ok(claimed);
    await harness.store.finish(claimed.lease, {
      kind: "superseded",
      summary: "re-run by the test",
    });
    const report = await harness.run({
      kind: "run.notice",
      threadKey,
      dedupeKey: `${queued.dedupeKey}:again`,
      payload: queued.payload,
    });
    assert.equal(report.job.outcome?.reason, "posted");
    const body = posts(harness, pr.ref)[0] ?? "";
    assert.match(body, /Job failed/u);
    assert.match(body, /the gate could not be read/u);
  });

  it("in shadow mode makes the same state transitions as live and withholds only the post", async () => {
    const scenario = async (harness: Harness): Promise<void> => {
      const pr = harness.addOptedInPr();
      const threadKey = harness.threadKey(pr.ref);
      const stop = { kind: "fix-failed", reason: "max-rounds", head: pr.headSha, detail: DETAIL };
      await harness.run(noticeJob(threadKey, { ...stop, kind: "fix-failed" }));
      const again = noticeJob(threadKey, { ...stop, kind: "fix-failed" });
      await harness.run({ ...again, dedupeKey: `${again.dedupeKey}:again` });
    };
    const { live, shadow } = await assertShadowParity(scenario);
    assert.equal(live.host.writes().length, 1);
    const flagged = shadow.effects.all().map((row) => [row.kind, row.detail?.["shadow"]]);
    assert.deepEqual(flagged.sort(), [
      [NOTICE_EFFECT, true],
      [TERMINAL_NOTICE_EFFECT, true],
    ]);
    assert.deepEqual(shadow.metrics, [], "nothing was posted, so nothing is counted");
  });

  it("posts for real once a repository that ran in shadow goes live", async () => {
    const { harness, pr, threadKey, job } = setup();
    harness.mode = "shadow";
    assert.equal((await harness.run(job())).job.outcome?.reason, "shadowed");
    assert.deepEqual(harness.host.writes(), []);
    harness.mode = "live";
    assert.equal((await harness.run(job({}, ":live"))).job.outcome?.reason, "posted");
    assert.equal((await harness.run(job({}, ":live2"))).job.outcome?.reason, "already");
    assert.equal(posts(harness, pr.ref).length, 1);
    assert.ok(threadKey);
  });

  describe("when several steps fail for one reason at one commit", () => {
    let run = 0;
    const failure = (threadKey: string, headSha: string, failedKind: string): NewJob => {
      run += 1;
      return {
        kind: "run.notice",
        threadKey,
        dedupeKey: `${threadKey}:run.notice:${String(run)}`,
        payload: { notice: "job-failed", reason: "handler-error", failedKind, headSha },
      };
    };
    /** What a version without the step in its key left behind: a ledger row and, unless lost, a comment. */
    const before = (
      s: ReturnType<typeof setup>,
      state: "attempted" | "confirmed",
      body?: string,
    ) => {
      const { harness, pr, threadKey } = s;
      const key = `job-failed:handler-error:${pr.headSha}`;
      harness.effects.seed(threadKey, NOTICE_EFFECT, key, state, pr.headSha);
      if (body !== undefined) harness.host.addComment({ kind: "pr", ...pr.ref }, BOT, body);
    };
    const oldBody = (head: string, step: string): string =>
      `**Job failed** at \`${head.slice(0, 12)}\`\n\n- Why: The job ${step} failed: broken\n\n` +
      `<!-- hail: notice kind=job-failed reason=handler-error head=${head} -->`;
    const outcomes = async (s: ReturnType<typeof setup>, steps: string[]) => {
      const seen = [];
      for (const step of steps) {
        const report = await s.harness.run(failure(s.threadKey, s.pr.headSha, step));
        seen.push(report.job.outcome?.reason);
      }
      return seen;
    };

    it("posts one notice for each step, and none for a repeat of the same step", async () => {
      const s = setup();
      const steps = ["route", "run.internal-review", "route", "run.internal-review"];
      assert.deepEqual(await outcomes(s, steps), ["posted", "posted", "already", "already"]);
      const bodies = posts(s.harness, s.pr.ref);
      assert.equal(bodies.length, 2);
      assert.match(bodies[0] ?? "", /The job route failed/u);
      assert.match(bodies[1] ?? "", /The job run\.internal-review failed/u);
    });

    it("does not take the notice of one step for the lost post of another", async () => {
      const s = setup();
      await outcomes(s, ["route"]);
      const key = `job-failed:run.fixer:handler-error:${s.pr.headSha}`;
      s.harness.effects.seed(s.threadKey, NOTICE_EFFECT, key, "attempted", s.pr.headSha);
      const lost = failure(s.threadKey, s.pr.headSha, "run.fixer");
      const first = (await s.harness.run(lost)).job;
      assert.deepEqual([first.state, posts(s.harness, s.pr.ref).length], ["queued", 1]);
      s.harness.clock.advance(30_000);
      assert.equal((await s.harness.run(lost)).job.outcome?.reason, "posted");
    });

    it("tells a limit once, whatever step the job names", async () => {
      const { harness, pr, job } = setup();
      const limit = { notice: "limit-reached", reason: "max-rounds" };
      await harness.run(job({ ...limit, failedKind: "run.fixer" }));
      await harness.run(job({ ...limit, failedKind: "run.internal-review" }, ":2"));
      assert.equal(posts(harness, pr.ref).length, 1);
    });

    for (const state of ["confirmed", "attempted"] as const) {
      it(`recognises a notice of the same step from before the upgrade (${state})`, async () => {
        const s = setup();
        before(s, state, oldBody(s.pr.headSha, "run.fixer"));
        assert.deepEqual(await outcomes(s, ["run.fixer", "route"]), ["already", "posted"]);
        assert.equal(posts(s.harness, s.pr.ref).length, 2);
      });
    }

    it("recognises it on a forge that keeps no hidden markers", async () => {
      const s = setup({ settings: { markerNamespace: null } });
      const old = oldBody(s.pr.headSha, "run.fixer").replace(/\n\n<!--.*$/u, "");
      before(s, "confirmed", old.replaceAll("\n", "\r\n"));
      assert.deepEqual(await outcomes(s, ["run.fixer", "route"]), ["already", "posted"]);
    });

    it("does not repeat a posted notice that somebody deleted, but does post one that was never sent", async () => {
      const deleted = setup();
      before(deleted, "confirmed");
      assert.deepEqual(await outcomes(deleted, ["run.fixer"]), ["already"]);
      const unsent = setup();
      before(unsent, "attempted");
      assert.deepEqual(await outcomes(unsent, ["run.fixer"]), ["posted"]);
    });

    it("takes no one else's comment for the earlier notice", async () => {
      const s = setup();
      before(s, "attempted");
      const forged = oldBody(s.pr.headSha, "run.fixer");
      s.harness.host.addComment({ kind: "pr", ...s.pr.ref }, BOB, forged);
      assert.deepEqual(await outcomes(s, ["run.fixer"]), ["posted"]);
    });

    it("posts for real, once per step, when a repository that ran in shadow goes live", async () => {
      const s = setup();
      s.harness.mode = "shadow";
      const old = `job-failed:handler-error:${s.pr.headSha}`;
      await s.harness.effects.record(s.threadKey, NOTICE_EFFECT, old, { shadow: true });
      const steps = ["route", "run.fixer"];
      assert.deepEqual(await outcomes(s, steps), ["shadowed", "shadowed"]);
      s.harness.mode = "live";
      assert.deepEqual(await outcomes(s, steps), ["posted", "posted"]);
      assert.deepEqual(await outcomes(s, steps), ["already", "already"]);
      assert.equal(posts(s.harness, s.pr.ref).length, 2);
    });

    it("tells both steps again after a trusted retry cleared the commit", async () => {
      const s = setup();
      await outcomes(s, ["route", "run.fixer"]);
      await s.harness.effects.clearHead(s.threadKey, NOTICE_EFFECT, s.pr.headSha);
      assert.deepEqual(await outcomes(s, ["route", "run.fixer"]), ["posted", "posted"]);
    });
  });

  it("fails a job that names no valid notice instead of posting something made up", async () => {
    const { harness, job } = setup();
    const report = await harness.run(job({ notice: "surprise" }));
    assert.equal(report.result, "failed");
    assert.equal(report.job.outcome?.reason, "invalid-notice");
    assert.deepEqual(harness.host.writes(), []);
    assert.deepEqual(report.queued, [], "a failed notice job gets no notice of its own");
  });
});

describe("a notice that a hold is in force", () => {
  const by = { id: "u-mona", login: "mona" };
  const holdNotices = (harness: Harness, pr: PrRef): string[] =>
    posts(harness, pr).filter((body) => /A merge hold is in force/u.test(body));

  function held() {
    const { harness, pr, threadKey } = setup();
    const job = noticeJob(threadKey, {
      kind: "gate-blocked",
      reason: "hold",
      head: pr.headSha,
      detail: "A merge hold is in force on this pull request.",
      what: "The pull request was not merged.",
    });
    return { harness, pr, threadKey, job };
  }

  it("posts once while the hold stands, and not again after the hold was lifted", async () => {
    const { harness, pr, threadKey, job } = held();
    await harness.holds.place(threadKey, "comment:h1", "held by command", by);
    const first = await harness.run(job);
    assert.equal(first.job.outcome?.reason, "posted");
    assert.equal(holdNotices(harness, pr.ref).length, 1);

    await harness.holds.lift(threadKey, "comment:h1", by);
    await voidStops(harness.deps, threadKey, pr.headSha, false);
    const second = await harness.run({ ...job, dedupeKey: `${job.dedupeKey}:again` });
    assert.equal(second.result, "ignored");
    assert.equal(second.job.outcome?.reason, "hold-cleared");
    assert.equal(holdNotices(harness, pr.ref).length, 1);
  });

  it("posts when a hold still stands", async () => {
    const { harness, pr, threadKey, job } = held();
    await harness.holds.place(threadKey, "comment:h1", "held by command", by);
    const report = await harness.run(job);
    assert.equal(report.job.outcome?.reason, "posted");
    assert.equal(holdNotices(harness, pr.ref).length, 1);
  });

  it("is not dropped when the holds cannot be read: it comes back, and is posted then", async () => {
    const { harness, pr, threadKey, job } = held();
    await harness.holds.place(threadKey, "comment:h1", "held by command", by);
    harness.holds.failReads = true;
    // The stops by comment stand in the same store, so consent cannot be read either.
    const first = await harness.run(job);
    assert.notEqual(first.result, "ignored");
    assert.equal(first.job.state, "queued");
    assert.deepEqual(posts(harness, pr.ref), []);
    harness.holds.failReads = false;
    const second = await harness.run({ ...job, dedupeKey: `${job.dedupeKey}:again` });
    assert.equal(second.job.outcome?.reason, "posted");
    assert.equal(holdNotices(harness, pr.ref).length, 1);
  });
});

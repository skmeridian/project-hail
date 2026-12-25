import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { JsonObject } from "../../../src/core/types.js";
import { expiryNoticeJob } from "../../../src/core/waits.js";
import type { PrRef } from "../../../src/forge/types.js";
import { NOTICE_EFFECT, TERMINAL_NOTICE_EFFECT } from "../../../src/pipeline/handlers/common.js";
import { noticeJob } from "../../../src/pipeline/handlers/common.js";
import { isDone } from "../../../src/pipeline/handlers/effect.js";
import { BOB, createHarness } from "./harness.js";
import type { Harness } from "./harness.js";
import { TURNS, everyMoment, turnAfter } from "./modeFlip.js";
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

  it("posts exactly one notice per stop however many jobs ask for it", async () => {
    const { harness, pr, job } = setup();
    await harness.run(job());
    const again = await harness.run(job({}, ":again"));
    assert.equal(again.job.outcome?.reason, "already");
    assert.equal(posts(harness, pr.ref).length, 1);
    assert.equal(harness.metrics.length, 1);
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

  it("fails a job that names no valid notice instead of posting something made up", async () => {
    const { harness, job } = setup();
    const report = await harness.run(job({ notice: "surprise" }));
    assert.equal(report.result, "failed");
    assert.equal(report.job.outcome?.reason, "invalid-notice");
    assert.deepEqual(harness.host.writes(), []);
    assert.deepEqual(report.queued, [], "a failed notice job gets no notice of its own");
  });
});

describe("notice handler: the write mode turns while it runs", () => {
  for (const [from, to] of TURNS) {
    it(`${from} to ${to}: a person counts as told only when the notice was posted`, async () => {
      const met = await everyMoment(async (reads) => {
        const { harness, pr, threadKey, job } = setup();
        const mode = turnAfter(harness, from, to, reads);
        const report = await harness.run(job());
        if (!mode.turned()) return false;
        const at = `after ${String(reads)} reads`;
        assert.equal(report.job.state, "queued", `${at}: the job starts over`);
        const row = await harness.effects.get(threadKey, TERMINAL_NOTICE_EFFECT, pr.headSha);
        const sent = posts(harness, pr.ref).length;
        if (from === "shadow") assert.equal(sent, 0, `${at}: nothing is posted`);
        if (row !== null) assert.equal(row.detail?.["shadow"] === true, sent === 0, at);

        harness.mode = "live";
        await harness.store.supersedeQueued(threadKey, "test");
        await harness.run(job({}, ":again"));
        assert.equal(posts(harness, pr.ref).length, 1, `${at}: posted once in all`);
        const stands = { threadKey, kind: TERMINAL_NOTICE_EFFECT, key: pr.headSha };
        assert.equal(await isDone(harness.deps, { writes: "live" }, stands), true, at);
        return true;
      });
      assert.ok(met > 1, `only ${String(met)} moments were tried`);
    });
  }
});

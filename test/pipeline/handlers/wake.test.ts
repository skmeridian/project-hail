import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { Job, WaitTrigger } from "../../../src/core/types.js";
import type { Actor, PullRequest } from "../../../src/forge/types.js";
import { TERMINAL_NOTICE_EFFECT } from "../../../src/pipeline/handlers/common.js";
import { PARK_LOOK_MS } from "../../../src/pipeline/handlers/gate.js";
import { COMMENT_LOOK_MS } from "../../../src/pipeline/handlers/wake.js";
import { BOB, BOT, MONA, createHarness } from "./harness.js";
import type { Harness, RunReport } from "./harness.js";
import { createStageHarness } from "./stageHarness.js";

const HOUR = 3_600_000;
const REPO = "octo-org/widgets";
const REVIEWER: Actor = { login: "review-helper[bot]", id: "9001", isBot: true };

const brief = (jobs: readonly Job[]): string[] =>
  jobs.map((job) => `${job.threadKey} ${job.kind}`).sort();

/** A pull request whose loop is parked: opted in, routed, nothing queued, one wait. */
async function parked(
  h: Harness,
  resumeOn: readonly WaitTrigger[],
  kind: "run.merge" | "run.external-review" = "run.merge",
  headSha?: string,
): Promise<{ readonly pr: PullRequest; readonly key: string }> {
  const pr = h.addOptedInPr(headSha === undefined ? {} : { headSha });
  const key = h.threadKey(pr.ref);
  await h.run(h.jobFor("pr.labeled", pr.ref));
  await h.store.supersedeQueued(key, "test");
  const until = new Date(h.clock.now().getTime() + 24 * HOUR);
  await h.waits.wait(key, pr.headSha, "test-stop", resumeOn, until, {
    followUp: { kind, payload: { headSha: pr.headSha } },
  });
  return { pr, key };
}

/** A check event as every adapter reports it: about a commit of the repository. */
const checkEvent = (
  h: Harness,
  headSha: string,
  n = 1,
  kind: "check_suite" | "workflow_run" = "check_suite",
): Promise<RunReport> =>
  h.run({
    kind,
    threadKey: REPO,
    dedupeKey: `${REPO}:${kind}:${String(n)}`,
    payload: { headSha },
  });

/** Runs the queued job of a kind on a thread, as a worker would. */
async function runQueued(h: Harness, key: string): Promise<RunReport> {
  const [job] = await h.store.list({ threadKey: key, states: ["queued"] });
  assert.ok(job !== undefined, `nothing is queued for ${key}`);
  const { kind, threadKey, dedupeKey, payload } = job;
  return h.run({ kind, threadKey, dedupeKey, payload });
}

/** A pull request whose loop began with `bot:on`, before the router saw it, and is parked like {@link parked}. */
async function parkedByCommand(
  resumeOn: readonly WaitTrigger[],
): Promise<{ readonly h: Harness; readonly pr: PullRequest; readonly key: string }> {
  const h = createHarness({
    settings: { consent: { mode: "command", on: "bot:on", off: "bot:off" } },
  });
  const pr = h.host.addPr({ author: { login: "alice", id: "u-alice" } });
  const key = h.threadKey(pr.ref);
  const { id } = h.host.addComment({ kind: "pr", ...pr.ref }, MONA, "bot:on");
  const on = await h.run(h.jobFor("comment", pr.ref, { commentId: id }));
  assert.deepEqual(brief(on.queued), [`${key} run.internal-review`]);
  await h.store.supersedeQueued(key, "test");
  const until = new Date(h.clock.now().getTime() + 24 * HOUR);
  await h.waits.wait(key, pr.headSha, "test-stop", resumeOn, until, {
    followUp: { kind: "run.merge", payload: { headSha: pr.headSha } },
  });
  return { h, pr, key };
}

describe("the first event after bot:on began the loop", () => {
  it("finds the pull request when checks report, and wakes its gate only", async () => {
    const { h, pr, key } = await parkedByCommand(["checks"]);
    const event = await checkEvent(h, pr.headSha);
    assert.deepEqual(brief(event.queued), [`${key} check_suite`]);
    await runQueued(h, key);
    assert.deepEqual(brief(await h.store.list({ states: ["queued"] })), [`${key} run.merge`]);
  });

  it("plans no second review when it goes through the router", async () => {
    const { h, pr, key } = await parkedByCommand(["checks"]);
    assert.deepEqual(brief((await h.run(h.jobFor("pr.edited", pr.ref))).queued), []);
    assert.equal((await h.waits.list(key)).length, 1);
  });

  it("starts the loop at a commit that came after the bot:on", async () => {
    const { h, pr, key } = await parkedByCommand(["checks"]);
    h.host.pushHead(pr.ref);
    const { queued } = await h.run(h.jobFor("pr.synchronize", pr.ref));
    assert.deepEqual(brief(queued), [`${key} run.internal-review`]);
  });
});

describe("a check event at a commit", () => {
  it("reaches every pull request parked at that commit, and wakes its gate", async () => {
    const h = createHarness();
    const head = "a".repeat(40);
    const one = await parked(h, ["checks"], "run.merge", head);
    const two = await parked(h, ["checks"], "run.merge", head);
    const other = await parked(h, ["checks"], "run.merge", "b".repeat(40));
    const event = await checkEvent(h, head);
    assert.equal(event.job.outcome?.reason, "checks-reported");
    assert.deepEqual(brief(event.queued), [`${one.key} check_suite`, `${two.key} check_suite`]);
    for (const { key } of [one, two]) await runQueued(h, key);
    assert.deepEqual(brief(await h.store.list({ states: ["queued"] })), [
      `${one.key} run.merge`,
      `${two.key} run.merge`,
    ]);
    assert.equal((await h.waits.list(other.key)).length, 1, "another commit is left alone");
  });

  it("becomes one job for each pull request, however many checks report", async () => {
    const h = createHarness();
    const { pr, key } = await parked(h, ["checks"]);
    for (let n = 0; n < 20; n += 1) {
      await checkEvent(h, pr.headSha, n, n === 0 ? "check_suite" : "workflow_run");
    }
    assert.deepEqual(brief(await h.store.list({ states: ["queued"] })), [`${key} check_suite`]);
    await runQueued(h, key);
    for (let n = 20; n < 40; n += 1) await checkEvent(h, pr.headSha, n, "workflow_run");
    await runQueued(h, key);
    assert.deepEqual(brief(await h.store.list({ states: ["queued"] })), [`${key} run.merge`]);
  });

  it("is never evidence: the woken gate reads the checks itself and parks again", async () => {
    const h = createStageHarness({ stages: { internal: "off", external: "off" } });
    h.world.checks = "pending";
    const { pr, key } = await parked(h, ["checks"]);
    await h.run({
      kind: "check_suite",
      threadKey: REPO,
      dedupeKey: `${REPO}:check_suite:1`,
      payload: { headSha: pr.headSha, conclusion: "success", state: "success" },
    });
    const told = await h.store.list({ threadKey: key, states: ["queued"] });
    assert.deepEqual(
      told.map((job) => job.payload),
      [{ headSha: pr.headSha }],
      "no result is passed on",
    );
    await runQueued(h, key);
    const gate = await runQueued(h, key);
    assert.equal(gate.job.outcome?.kind, "done");
    assert.deepEqual(gate.queued, []);
    assert.equal((await h.waits.list(key))[0]?.reason, "checks-pending");
  });

  it("asks the code host nothing, and leaves a finished pull request alone", async () => {
    const h = createHarness();
    const { pr, key } = await parked(h, ["checks"]);
    await h.waits.clear(key);
    await h.effects.record(key, TERMINAL_NOTICE_EFFECT, pr.headSha);
    const before = h.host.calls.length;
    const event = await checkEvent(h, pr.headSha);
    assert.deepEqual(event.queued, []);
    assert.equal(h.host.calls.length, before);
  });

  it("does nothing for a repository that is not configured, not held, or an event without a commit", async () => {
    const strange = createHarness();
    strange.settings = null;
    const none = await checkEvent(strange, "a".repeat(40));
    assert.equal(none.job.outcome?.reason, "repo-not-configured");
    const foreign = createHarness({
      overrides: { mayAct: () => Promise.resolve({ allowed: false, notNow: false }) },
    });
    const refused = await checkEvent(foreign, "a".repeat(40));
    assert.equal(refused.job.outcome?.reason, "not-owned");
    const moved = createHarness({
      overrides: { mayAct: () => Promise.resolve({ allowed: false, notNow: true }) },
    });
    const later = await checkEvent(moved, "a".repeat(40));
    assert.equal(later.job.state, "queued", "another instance holds it now: the event is kept");
    const empty = await checkEvent(createHarness(), "");
    assert.equal(empty.job.outcome?.reason, "no-thread");
  });
});

describe("a draft marked ready", () => {
  for (const kind of ["pr.opened", "pr.edited"] as const) {
    it(`wakes the gate on ${kind}, and not what waits for checks`, async () => {
      const h = createHarness();
      const draft = await parked(h, ["command", "push", "label", "manual"]);
      const woken = await h.run(h.jobFor(kind, draft.pr.ref, { authorId: BOB.id ?? "" }));
      assert.deepEqual(brief(woken.queued), [`${draft.key} run.merge`]);
      const other = createHarness();
      const checks = await parked(other, ["checks"]);
      const left = await other.run(other.jobFor(kind, checks.pr.ref, { authorId: BOB.id ?? "" }));
      assert.deepEqual(left.queued, []);
    });
  }
});

describe("a comment while the external review is awaited", () => {
  const scene = async (): Promise<{
    h: Harness;
    key: string;
    say: (author: Actor, hints?: Record<string, string>) => Promise<RunReport>;
  }> => {
    const h = createHarness();
    const { pr, key } = await parked(h, ["comment", "review"], "run.external-review");
    const say = async (author: Actor, hints = {}): Promise<RunReport> => {
      const target = { kind: "pr" as const, ...pr.ref };
      const comment = h.host.addComment(target, author, "Looks good at this commit.");
      return h.run(h.jobFor("comment", pr.ref, { commentId: comment.id, ...hints }, comment.id));
    };
    return { h, key, say };
  };

  it("makes the step look soon, whoever wrote it, and keeps the wait until then", async () => {
    for (const author of [BOB, REVIEWER]) {
      const { h, key, say } = await scene();
      const report = await say(author);
      assert.equal(report.job.outcome?.reason, "not-a-command");
      assert.deepEqual(brief(report.queued), [`${key} run.external-review`], author.login);
      const due = report.queued[0]?.availableAt.getTime();
      assert.equal(due, h.clock.now().getTime() + COMMENT_LOOK_MS);
      assert.equal((await h.waits.list(key)).length, 1);
    }
  });

  it("does so for an event that names its author without an account id", async () => {
    const { key, say } = await scene();
    const report = await say(REVIEWER, { author: REVIEWER.login });
    assert.equal(report.job.outcome?.reason, "author-unidentified");
    assert.deepEqual(brief(report.queued), [`${key} run.external-review`]);
  });

  it("wakes nothing for a comment whose author the code host does not identify: it could be Hail's own", async () => {
    for (const hints of [{}, { author: BOT.login }]) {
      const { h, key, say } = await scene();
      assert.deepEqual((await say({ login: BOT.login }, hints)).queued, []);
      assert.equal((await h.waits.list(key)).length, 1, "the wait goes on");
    }
  });

  it("ignores Hail's own comment, whether or not the event names its author", async () => {
    for (const hints of [{}, { author: BOT.login }, { authorId: BOT.id ?? "" }]) {
      const { say } = await scene();
      assert.deepEqual((await say(BOT, hints)).queued, []);
    }
  });

  it("costs one look for a burst, and steady comments do not put it off", async () => {
    const { h, say } = await scene();
    const due = (await say(BOB)).queued[0]?.availableAt.getTime();
    for (let n = 0; n < 10; n += 1) {
      h.clock.advance(10_000);
      const { queued } = await say(BOB);
      assert.equal(queued.length, 1);
      assert.equal(queued[0]?.availableAt.getTime(), due);
    }
  });

  it("starts nothing when no step waits for a comment", async () => {
    const h = createHarness();
    const { pr } = await parked(h, ["checks"]);
    const comment = h.host.addComment({ kind: "pr", ...pr.ref }, BOB, "Nice.");
    const report = await h.run(h.jobFor("comment", pr.ref, { commentId: comment.id }, "c1"));
    assert.deepEqual(report.queued, []);
  });
});

describe("the slow look of a parked gate", () => {
  it("comes back every hour, costs few requests, and the stop still ends at its limit", async () => {
    const h = createStageHarness({ stages: { internal: "off", external: "off" } });
    const pr = h.addOptedInPr({ draft: true });
    const key = h.threadKey(pr.ref);
    const start = h.clock.now().getTime();
    let report = await h.run(h.jobFor("run.merge", pr.ref, { headSha: pr.headSha }));
    let looks = 0;
    for (; (await h.waits.list(key)).length > 0; looks += 1) {
      const [wait] = await h.waits.list(key);
      const due = wait?.expiresAt?.getTime() ?? 0;
      assert.ok(due - h.clock.now().getTime() <= PARK_LOOK_MS);
      h.clock.advance(due - h.clock.now().getTime());
      await h.waits.takeExpired(h.clock.now(), 10);
      const before = h.host.calls.length;
      report = await runQueued(h, key);
      assert.ok(h.host.calls.length - before <= 15, String(h.host.calls.length - before));
    }
    assert.deepEqual(
      report.queued.map((job) => job.kind),
      ["run.notice"],
    );
    assert.equal(h.clock.now().getTime() - start, looks * PARK_LOOK_MS);
    assert.equal(looks, 24);
  });
});

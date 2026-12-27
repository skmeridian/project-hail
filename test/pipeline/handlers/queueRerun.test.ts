import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { TransientError } from "../../../src/core/types.js";
import type { Job } from "../../../src/core/types.js";
import type { PullRequest } from "../../../src/forge/types.js";
import { MERGE_EFFECT } from "../../../src/pipeline/handlers/mergeIo.js";
import { QUEUE_RERUN_EFFECT, rerunText } from "../../../src/pipeline/handlers/queueRerun.js";
import { MONA } from "./harness.js";
import { createStageHarness } from "./stageHarness.js";
import type { StageHarness } from "./stageHarness.js";

const MINUTE = 60_000;
const BATCH = "b".repeat(40);
const RUN = { id: "77", key: "ci", ref: "queue", headSha: BATCH, status: "completed" } as const;
/** The end of the log of a job whose installation step lost its connection. */
const NOISE = [
  "=== job unit (1) ===",
  "##[group]Run npm ci",
  "npm ci",
  "shell: /usr/bin/bash -e {0}",
  "##[endgroup]",
  "npm error code ECONNRESET",
  "##[error]Process completed with exit code 1.",
].join("\n");

interface Scene {
  readonly h: StageHarness;
  readonly pr: PullRequest;
  /** What the queue's checks answer from now on. */
  checks: { failed: boolean; running: boolean };
  /** Runs the merge job; returns the notices it queued and whether it comes back. */
  look(): Promise<{ notices: string[]; again: boolean; reason: string | undefined }>;
  sent(): number;
}

/** A pull request the queue dropped, one look before Hail calls it an eviction. */
async function dropped(log = NOISE, maxRounds = 2): Promise<Scene> {
  const h = createStageHarness({ stages: { internal: "off", external: "off" } });
  h.mergeConfig = { ...h.mergeConfig, mode: "queue" };
  const pr = h.addOptedInPr();
  const key = h.threadKey(pr.ref);
  h.host.enableMergeQueue(pr.ref.repo, pr.baseBranch);
  const s: Scene = {
    ...{ h, pr },
    checks: { failed: true, running: false },
    look: async () => {
      await h.store.supersedeQueued(key, "test", ["run.merge", "run.notice"]);
      const { job, queued } = await h.run(
        h.jobFor("run.merge", pr.ref, { headSha: pr.headSha, execute: true }, "execute"),
      );
      const of = (kind: Job["kind"]) => queued.filter((one) => one.kind === kind);
      const notices = of("run.notice").map(({ payload }) => {
        const { detail } = payload;
        return typeof detail === "string" ? detail : "";
      });
      return { notices, again: of("run.merge").length > 0, reason: job.outcome?.reason };
    },
    sent: () => h.host.writes().filter(({ op }) => op === "ciReruns.rerun").length,
  };
  Object.assign(h.stage.facts, {
    queueChecks: () =>
      Promise.resolve({
        running: s.checks.running,
        failed: s.checks.failed ? [{ name: "unit", pipelineId: "77" }] : [],
      }),
    checkLog: () => ({ maxBytes: 32_768, locateSecrets: () => [] }),
    queueRerun: () => ({ maxRounds, waitMs: 60 * MINUTE }),
  });
  h.host.addPipeline(pr.ref.repo, { ...RUN, attempt: 1 }, log);
  await s.look();
  h.clock.advance(MINUTE);
  const at = h.clock.now().toISOString();
  h.host.setQueueState(pr.ref, null);
  h.host.setQueueRemoval(pr.ref, { at, reason: "checks-failed", batchSha: BATCH });
  await s.look();
  return s;
}

describe("an eviction whose checks failed outside the code", () => {
  it("runs a check again whose runner went away, and not one that only prints so", async () => {
    const said = "##[error]The hosted runner lost communication with the server.";
    const log = `=== job unit (1) ===\n##[group]Run make verify\n${said}\n##[error]exit code 1.`;
    const real = await dropped(log);
    assert.equal((await real.look()).notices.length, 1);
    assert.equal(real.sent(), 0);

    const lost = await dropped(log);
    lost.h.host.setBrokenOff(lost.pr.ref.repo, "77", [{ name: "unit", step: "unfinished" }]);
    assert.deepEqual((await lost.look()).notices, []);
    assert.equal(lost.sent(), 1);

    const unread = await dropped(log);
    unread.h.host.fail("ci.brokenOff", "forbidden");
    assert.equal((await unread.look()).notices.length, 1, "unknown is taken for real");
    assert.equal(unread.sent(), 0);
  });

  it("runs them again once, waits without a word, and tells once that they passed", async () => {
    const s = await dropped();
    const asked = await s.look();
    assert.deepEqual([asked.notices, asked.again, asked.reason], [[], true, "queue-rerun"]);
    assert.equal(s.sent(), 1);
    const call = s.h.host.writes().find(({ op }) => op === "ciReruns.rerun");
    assert.deepEqual(call?.args.slice(1), ["77", { failedOnly: true }]);

    // A second job right away, as after a restart: the old result is not read as a new one.
    assert.deepEqual((await s.look()).notices, []);
    s.h.clock.advance(5 * MINUTE);
    s.checks = { failed: false, running: true };
    assert.deepEqual((await s.look()).notices, []);
    s.checks = { failed: false, running: false };
    const done = await s.look();
    assert.equal(done.notices.length, 1);
    assert.match(done.notices[0] ?? "", /ran them again and they passed/u);
    assert.equal(done.again, false);

    // As after a crash before the notice was queued: the same words again, nothing else.
    assert.deepEqual((await s.look()).notices, done.notices);
    assert.equal(s.sent(), 1);
    const enqueued = s.h.host.writes().filter(({ op }) => op === "mergeQueue.enqueue");
    assert.equal(enqueued.length, 1, "never put back by itself");
  });

  it("does not start a run again that ended before its outcome was on record", async () => {
    const s = await dropped();
    const { h, pr } = s;
    // The request arrives and the run ends, but the worker dies before the record.
    const confirm = h.effects.confirm.bind(h.effects);
    h.effects.confirm = async (...args) => {
      if (args[1] !== QUEUE_RERUN_EFFECT) return confirm(...args);
      h.effects.confirm = confirm;
      h.host.addAttempt(pr.ref.repo, "77");
      throw new TransientError("the database is away");
    };
    await s.look();
    assert.equal(s.sent(), 1);
    await s.look();
    assert.equal(s.sent(), 1);
  });

  it("takes a failure that the check attaches to a file for one of the code", async () => {
    const s = await dropped();
    const failed = [{ name: "unit", pipelineId: "77", annotationsId: "5" }];
    Object.assign(s.h.stage.facts, {
      queueChecks: () => Promise.resolve({ running: false, failed }),
    });
    const { repo } = s.pr.ref;
    s.h.host.setAnnotations(repo, "5", [
      { path: ".github", line: 1, level: "failure", message: "exit code 1" },
      { path: "src/widgets/a.ts", line: 9, level: "failure", message: "No total" },
    ]);
    const { notices } = await s.look();
    assert.equal(s.sent(), 0);
    assert.match(notices[0] ?? "", /at `src\/widgets\/a\.ts:9`/u);
    assert.doesNotMatch(notices[0] ?? "", /problem of the network/u);
  });

  it("does not send a request twice whose answer got lost, also when its run is over", async () => {
    const s = await dropped();
    s.h.host.fail("ciReruns.rerun", "transient", { times: 1 });
    await s.look();
    assert.equal(s.sent(), 1);
    // The code host had taken it: the second attempt ran and is over.
    s.h.host.addAttempt(s.pr.ref.repo, "77");
    s.h.clock.advance(5 * MINUTE);
    s.checks = { failed: false, running: false };
    assert.match((await s.look()).notices[0] ?? "", /ran them again and they passed/u);
    assert.equal(s.sent(), 1);
  });

  it("sends a request again that the code host never took", async () => {
    const s = await dropped();
    s.h.host.fail("ciReruns.rerun", "transient", { times: 1 });
    await s.look();
    assert.equal(s.sent(), 1);
    // One read that does not show it may be behind.
    assert.deepEqual([(await s.look()).notices, s.sent()], [[], 1]);
    s.h.clock.advance(MINUTE);
    assert.deepEqual((await s.look()).notices, []);
    assert.equal(s.sent(), 2);
  });

  it("does not send a lost request again when the code host stops counting the attempts", async () => {
    const s = await dropped();
    s.h.host.fail("ciReruns.rerun", "transient", { times: 1 });
    await s.look();
    s.h.host.addPipeline(s.pr.ref.repo, RUN); // The same run, without a count.
    await s.look();
    s.h.clock.advance(MINUTE);
    const { notices } = await s.look();
    assert.equal(s.sent(), 1);
    assert.equal(notices.length, 1, "a person is told instead");
  });

  it("sends nothing while the attempts of the runs cannot be read", async () => {
    const s = await dropped();
    s.h.host.fail("ci.list", "forbidden", { times: 1 });
    const look = await s.look();
    assert.deepEqual([look.notices, look.again, s.sent()], [[], true, 0]);
    await s.look();
    assert.equal(s.sent(), 1);
  });

  it("stops at the limit of rounds", async () => {
    const s = await dropped(NOISE, 2);
    for (let n = 0; n < 2; n += 1) {
      assert.deepEqual((await s.look()).notices, []);
      s.h.clock.advance(5 * MINUTE);
    }
    const { notices } = await s.look();
    assert.match(notices[0] ?? "", /again \(2x\) and they failed again/u);
    assert.equal(s.sent(), 2);
  });

  it("is woken by the end of its stored wait when no worker looked, and tells it once", async () => {
    const s = await dropped();
    const { h } = s;
    const key = h.threadKey(s.pr.ref);
    await s.look();
    s.checks = { failed: false, running: true };
    h.clock.advance(20 * MINUTE);
    await s.look();
    const waits = await h.waits.list(key);
    assert.deepEqual(
      waits.map(({ reason, head }) => [reason, head]),
      [["queue-rerun", s.pr.headSha]],
    );
    assert.deepEqual(await h.waits.takeExpired(h.clock.now(), 10), []);
    // The end is counted from the start: the second look did not move it.
    h.clock.advance(40 * MINUTE);
    const [ended] = await h.waits.takeExpired(h.clock.now(), 10);
    assert.deepEqual(ended?.followUp, {
      kind: "run.merge",
      payload: { headSha: s.pr.headSha, execute: true },
    });
    assert.equal((await s.look()).notices.length, 1);
    assert.deepEqual(await h.waits.list(key), []);
  });

  it("keeps waiting while the code host cannot be read", async () => {
    const s = await dropped();
    await s.look();
    s.h.clock.advance(5 * MINUTE);
    s.h.host.fail("mergeQueue.lastRemoval", "transient");
    const look = await s.look();
    assert.deepEqual([look.notices, look.again], [[], true]);
    assert.equal(s.sent(), 1);
  });

  it("ends the wait in time, measured from its start", async () => {
    const s = await dropped();
    await s.look();
    s.checks = { failed: false, running: true };
    s.h.clock.advance(59 * MINUTE);
    assert.deepEqual((await s.look()).notices, []);
    s.h.clock.advance(MINUTE);
    assert.match((await s.look()).notices[0] ?? "", /no result could be read in time/u);
  });

  it("starts nothing for a failed test", async () => {
    const s = await dropped(NOISE.replace("npm error", "✖ reconnects (2ms)\nnpm error"));
    assert.match((await s.look()).notices[0] ?? "", /`reconnects`/u);
    assert.equal(s.sent(), 0);
  });

  it("starts no second round while merging is stopped, and does not deny the first", async () => {
    const s = await dropped();
    await s.look();
    s.h.clock.advance(5 * MINUTE);
    s.h.world.killSwitch = true;
    assert.match((await s.look()).notices[0] ?? "", /again \(1x\) and they failed again/u);
    assert.equal(s.sent(), 1);
  });

  it("starts nothing without consent", async () => {
    const s = await dropped();
    const absent = () => Promise.resolve({ granted: false, reason: "absent" });
    Object.assign(s.h.stage, { readConsent: absent });
    await s.look();
    assert.equal(s.sent(), 0);
  });

  it("starts no second round while a hold stands, and does not deny the first", async () => {
    const s = await dropped();
    await s.look();
    s.h.clock.advance(5 * MINUTE);
    const hold = { id: "h1", reason: "wait" };
    Object.assign(s.h.stage.holds, { active: () => Promise.resolve([hold]) });
    const { notices } = await s.look();
    assert.match(notices[0] ?? "", /again \(1x\) and they failed again/u);
    assert.equal(s.sent(), 1);
  });

  it("starts no second round after an `off` that no job handled yet, and queues its job", async () => {
    const s = await dropped();
    await s.look();
    s.h.clock.advance(5 * MINUTE);
    const off = s.h.host.addComment({ kind: "pr", ...s.pr.ref }, MONA, "bot:off");
    await s.look();
    assert.equal(s.sent(), 1);
    const threadKey = s.h.threadKey(s.pr.ref);
    const jobs = await s.h.store.list({ threadKey, states: ["queued"], kinds: ["comment"] });
    assert.deepEqual(
      jobs.map(({ payload }) => payload["commentId"]),
      [off.id],
    );
  });

  it("queues the job of a lost `off` also while a hold stands", async () => {
    const s = await dropped();
    await s.look();
    s.h.clock.advance(5 * MINUTE);
    Object.assign(s.h.stage.holds, {
      active: () => Promise.resolve([{ id: "h1", reason: "wait" }]),
    });
    s.h.host.addComment({ kind: "pr", ...s.pr.ref }, MONA, "bot:off");
    await s.look();
    assert.equal(s.sent(), 1);
    const threadKey = s.h.threadKey(s.pr.ref);
    const jobs = await s.h.store.list({ threadKey, states: ["queued"], kinds: ["comment"] });
    assert.equal(jobs.length, 1);
  });

  it("sends nothing in shadow mode", async () => {
    const s = await dropped();
    s.h.mode = "shadow";
    await s.look();
    assert.equal(s.sent(), 0);
  });

  it("tells it when the code host refuses the re-run", async () => {
    const s = await dropped();
    s.h.host.fail("ciReruns.rerun", "forbidden");
    const { notices } = await s.look();
    assert.match(notices[0] ?? "", /did not run the checks again/u);
  });

  it("leaves the wait when the pull request moved on, and says nothing", async () => {
    const moved = await dropped();
    await moved.look();
    moved.h.host.pushHead(moved.pr.ref);
    const next = await moved.look();
    assert.deepEqual([next.notices, next.reason], [[], "head-moved"]);

    const requeued = await dropped();
    await requeued.look();
    requeued.h.host.setQueueState(requeued.pr.ref, "queued");
    const look = await requeued.look();
    assert.deepEqual([look.notices, look.again], [[], true]);
    const row = await requeued.h.effects.get(
      requeued.h.threadKey(requeued.pr.ref),
      ...[MERGE_EFFECT, requeued.pr.headSha],
    );
    // The entry is a person's. Recorded as Hail's, a hold or a stop would take it out.
    assert.equal(row?.detail?.["state"], "evicted");
  });
});

describe("rerunText", () => {
  it("claims a re-run only where there was one", () => {
    assert.equal(rerunText("none", "Why.", 0), "Why.");
    assert.doesNotMatch(rerunText("unavailable", "Why.", 0), /ran them again/u);
  });
});

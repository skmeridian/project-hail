import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { Job } from "../../../src/core/types.js";
import type { PullRequest } from "../../../src/forge/types.js";
import type { GateDeps } from "../../../src/pipeline/handlers/gateFacts.js";
import { READY_EFFECT } from "../../../src/pipeline/handlers/merge.js";
import { BRANCH_DELETE_EFFECT } from "../../../src/pipeline/handlers/mergeAfter.js";
import { MERGE_EFFECT, QUEUE_FAILURE_EFFECT } from "../../../src/pipeline/handlers/mergeIo.js";
import type { MergeConfig } from "../../../src/pipeline/merge/types.js";
import type { MemoryEffectLedger } from "../../fakes/memoryEffectLedger.js";
import type { RunReport } from "./harness.js";
import { storeState } from "./parity.js";
import { BOB } from "./harness.js";
import { createStageHarness } from "./stageHarness.js";
import type { StageHarness } from "./stageHarness.js";

const MINUTE = 60_000;

interface Scene {
  readonly h: StageHarness;
  readonly pr: PullRequest;
  readonly key: string;
  /** Runs the merge job of the pull request's first head. */
  merge(): Promise<RunReport>;
  sent(op: string): number;
  row(kind?: string, key?: string): ReturnType<MemoryEffectLedger["get"]>;
}

function scene(
  config: Partial<MergeConfig> = {},
  extra?: (h: StageHarness) => Partial<GateDeps>,
): Scene {
  const h = createStageHarness({ stages: { internal: "off", external: "off" } }, extra);
  h.mergeConfig = { ...h.mergeConfig, ...config };
  const pr = h.addOptedInPr();
  const key = h.threadKey(pr.ref);
  return {
    h,
    pr,
    key,
    merge: async () => {
      // The harness claims the oldest job of the kind: set aside what the last run queued for it.
      await h.store.supersedeQueued(key, "test", ["run.merge", "run.notice"]);
      return h.run(
        h.jobFor("run.merge", pr.ref, { headSha: pr.headSha, execute: true }, "execute"),
      );
    },
    sent: (op) => h.host.writes().filter((call) => call.op === op).length,
    row: (kind = MERGE_EFFECT, at = pr.headSha) => h.effects.get(key, kind, at),
  };
}

const notices = (queued: readonly Job[]): unknown[] =>
  queued.filter((job) => job.kind === "run.notice").map((job) => job.payload["reason"]);
const merges = (queued: readonly Job[]): Job[] => queued.filter((job) => job.kind === "run.merge");

/** Runs `change` right after the merge was reserved: the last moment before the final reads. */
function betweenPlanAndWrite(s: Scene, change: () => unknown): void {
  const reserve = s.h.effects.reserve.bind(s.h.effects);
  s.h.effects.reserve = async (threadKey, kind, key, head) => {
    const held = await reserve(threadKey, kind, key, head);
    if (kind === MERGE_EFFECT) await change();
    return held;
  };
}

describe("run.merge handler: the merge executor", () => {
  it("is reached from a gate pass, merges once at the expected head and deletes the branch", async () => {
    const s = scene();
    const gate = await s.h.run(s.h.jobFor("run.merge", s.pr.ref, { headSha: s.pr.headSha }));
    assert.equal(gate.job.outcome?.reason, "gate-pass");
    assert.equal(merges(gate.queued)[0]?.payload["execute"], true);
    const { job, queued } = await s.merge();
    assert.equal(job.outcome?.reason, "merged");
    assert.deepEqual(queued, []);
    assert.equal(s.h.host.peekPr(s.pr.ref).state, "merged");
    const options = s.h.host.writes().find((call) => call.op === "prs.merge")?.args[1] as {
      expectedHead: string;
      commitTitle?: string;
    };
    assert.equal(options.expectedHead, s.pr.headSha);
    assert.ok(options.commitTitle);
    assert.ok(!options.commitTitle.includes(s.pr.title), "an untrusted title is not used");
    assert.equal(s.sent("repo.deleteBranch"), 1);
    assert.ok(s.h.metrics.includes("hail_merges_total{mode=direct,result=merged}"));
    assert.equal((await s.merge()).job.outcome?.reason, "merge-already-done");
    assert.equal(s.sent("prs.merge"), 1, "a redelivered job merges nothing");
    assert.equal(s.sent("repo.deleteBranch"), 1);
  });

  it("goes back to the gate when the head moved, before or during the call", async () => {
    const before = scene();
    const next = before.h.host.pushHead(before.pr.ref);
    const early = await before.merge();
    assert.equal(early.job.outcome?.reason, "head-moved");
    assert.equal(merges(early.queued)[0]?.payload["headSha"], next);
    assert.equal(before.sent("prs.merge"), 0);

    const during = scene();
    betweenPlanAndWrite(during, () => during.h.host.pushHead(during.pr.ref));
    const late = await during.merge();
    assert.equal(late.job.outcome?.reason, "head-moved");
    assert.deepEqual(notices(late.queued), []);
    assert.equal(merges(late.queued).length, 1);
    assert.equal(during.h.host.peekPr(during.pr.ref).state, "open");
    assert.equal(await during.row(), null, "a proven refusal frees the effect");
  });

  it("settles an unknown outcome by reading, and never sends the merge again", async () => {
    const s = scene();
    s.h.host.fail("prs.merge", "transient", { times: 1 });
    const first = await s.merge();
    assert.equal(first.job.outcome?.reason, "merge-unconfirmed");
    assert.equal(merges(first.queued).length, 1);
    assert.equal((await s.row())?.state, "attempted");
    // The forge had taken the request after all.
    await s.h.host.prs.merge(s.pr.ref, { method: "squash", expectedHead: s.pr.headSha });
    const sent = s.sent("prs.merge");
    const second = await s.merge();
    assert.equal(second.job.outcome?.reason, "merged");
    assert.equal(s.sent("prs.merge"), sent);
  });

  it("tells a person once when the outcome stays unknown, and still does not send again", async () => {
    const s = scene();
    s.h.host.fail("prs.merge", "transient", { times: 1 });
    await s.merge();
    await s.merge();
    const last = await s.merge();
    assert.deepEqual(notices(last.queued), ["merge-outcome-unknown"]);
    assert.deepEqual(merges(last.queued), []);
    const again = await s.merge();
    assert.equal(again.job.outcome?.reason, "merge-outcome-unknown");
    assert.equal(s.sent("prs.merge"), 1);
    assert.equal((await s.row())?.state, "attempted");
  });

  it("reports a merge at another commit and a definite refusal with one notice each", async () => {
    const other = scene();
    other.h.host.fail("prs.merge", "transient", { times: 1 });
    await other.merge();
    const head = other.h.host.pushHead(other.pr.ref);
    await other.h.host.prs.merge(other.pr.ref, { method: "squash", expectedHead: head });
    assert.deepEqual(notices((await other.merge()).queued), ["merged-other-head"]);

    const refused = scene();
    refused.h.host.blockMerge(refused.pr.ref, "policy");
    const { queued } = await refused.merge();
    assert.deepEqual(notices(queued), ["forge-not-mergeable"]);
    assert.equal(await refused.row(), null, "nothing was written, so a retry may try again");
  });

  it("waits for the reset of a rate limit and then merges", async () => {
    const s = scene();
    const reset = new Date(s.h.clock.now().getTime() + 10 * MINUTE);
    s.h.host.rateLimit("prs.merge", reset, { times: 1 });
    const { job, queued } = await s.merge();
    assert.equal(job.state, "queued");
    assert.ok(job.availableAt >= reset);
    assert.deepEqual(notices(queued), []);
    assert.equal(await s.row(), null);
    assert.equal((await s.merge()).job.outcome?.reason, "merged");
  });

  it("sends nothing when consent, a hold or the owner changes between the plan and the write", async () => {
    const consent = scene();
    betweenPlanAndWrite(consent, () => consent.h.host.editPr(consent.pr.ref, { labels: [] }));
    assert.equal((await consent.merge()).job.outcome?.reason, "no-consent");

    const hold = scene();
    const active = hold.h.holds.active.bind(hold.h.holds);
    let held = false;
    hold.h.holds.active = async (threadKey) =>
      held
        ? [{ reason: "do not merge" } as Awaited<ReturnType<typeof active>>[number]]
        : active(threadKey);
    betweenPlanAndWrite(hold, () => (held = true));
    const back = await hold.merge();
    assert.equal(back.job.outcome?.reason, "hold");
    assert.equal(merges(back.queued)[0]?.payload["execute"], undefined, "the gate says why");

    const owner = scene();
    betweenPlanAndWrite(owner, () => (owner.h.epoch += 1));
    assert.equal((await owner.merge()).job.outcome?.reason, "not-owned");

    for (const s of [consent, hold, owner]) {
      assert.equal(s.sent("prs.merge"), 0);
      assert.equal(await s.row(), null);
    }
  });

  it("sends nothing when a last read fails or the lease is lost", async () => {
    const unread = scene();
    betweenPlanAndWrite(unread, () => {
      unread.h.holds.active = () => Promise.reject(new Error("store down"));
    });
    assert.notEqual((await unread.merge()).job.outcome?.kind, "done");
    assert.equal(unread.sent("prs.merge"), 0);

    const lost = scene();
    // The ledger's answer when the job's lease no longer matches.
    lost.h.effects.markAttempted = () => Promise.resolve(false);
    const { job } = await lost.merge();
    assert.notEqual(job.outcome?.kind, "done");
    assert.equal(lost.sent("prs.merge"), 0);
    assert.equal((await lost.row())?.state, "reserved", "never sent: the next holder plans again");
  });

  it("hands what the gate blocks back to the gate, and stops on the operator's switch itself", async () => {
    const red = scene();
    red.h.world.checks = "red";
    const back = await red.merge();
    assert.deepEqual(notices(back.queued), []);
    assert.equal(merges(back.queued)[0]?.payload["execute"], undefined);

    const off = scene();
    off.h.world.killSwitch = true;
    assert.deepEqual(notices((await off.merge()).queued), ["kill-switch"]);
    for (const s of [red, off]) assert.equal(s.sent("prs.merge"), 0);
  });

  describe("after a gate pass, what changed before the merge job ran stops it", () => {
    const reviewed = (s: Scene, verdict: "pass" | "changes"): Promise<unknown> =>
      s.h.verdicts.record({
        threadKey: s.key,
        headSha: s.pr.headSha,
        source: "internal",
        verdict,
        cycle: 1,
        detail: {},
      });
    const changes: Readonly<Record<string, (s: Scene) => unknown>> = {
      "the head": (s) => s.h.host.pushHead(s.pr.ref),
      checks: (s) => (s.h.world.checks = "red"),
      threads: (s) => s.h.host.addThread(s.pr.ref, { author: BOB, body: "please look" }),
      "the internal review": (s) => reviewed(s, "changes"),
      "a person's review": (s) =>
        s.h.host.addReview(s.pr.ref, { author: BOB, state: "changes_requested" }),
    };
    for (const [what, change] of Object.entries(changes)) {
      it(what, async () => {
        const s = scene();
        s.h.stages = { internal: "required", external: "off" };
        s.h.gateConfig = {
          ...s.h.gateConfig,
          internalReview: "required",
          allowUnreviewed: false,
        };
        await reviewed(s, "pass");
        const gate = await s.h.run(s.h.jobFor("run.merge", s.pr.ref, { headSha: s.pr.headSha }));
        assert.equal(gate.job.outcome?.reason, "gate-pass");
        await change(s);
        const { job, queued } = await s.merge();
        assert.equal(s.sent("prs.merge"), 0, job.outcome?.reason);
        assert.equal(await s.row(), null);
        assert.equal(merges(queued)[0]?.payload["execute"], undefined, "the gate decides again");
      });
    }
  });

  it("writes switched off before the job ran, or under the plan, send nothing", async () => {
    const off = scene();
    off.h.mode = "off";
    assert.equal((await off.merge()).job.outcome?.reason, "writes-off");
    const late = scene();
    betweenPlanAndWrite(late, () => (late.h.mode = "off"));
    await late.merge();
    for (const s of [off, late]) assert.equal(s.sent("prs.merge"), 0);
  });

  it("waits for a freeze to end with one notice and a job at that time", async () => {
    const s = scene();
    const now = s.h.clock.now().getTime();
    const until = new Date(now + 60 * MINUTE);
    const freeze = {
      from: new Date(now - MINUTE),
      to: until,
      label: "holiday",
    };
    s.h.mergeConfig = { ...s.h.mergeConfig, freezes: [freeze] };
    const { queued } = await s.merge();
    assert.deepEqual(notices(queued), ["merge-freeze"]);
    assert.equal(merges(queued)[0]?.availableAt.getTime(), until.getTime());
    s.h.clock.advance(61 * MINUTE);
    assert.equal((await s.merge()).job.outcome?.reason, "merged");
  });

  it("never deletes a branch another open pull request targets, that moved, or that it cannot check", async () => {
    const targeted = scene();
    targeted.h.host.addPr({ baseBranch: targeted.pr.headBranch });
    const moved = scene();
    const unread = scene();
    unread.h.host.fail("prs.list", "forbidden");
    moved.h.host.setBranch(moved.pr.ref.repo, moved.pr.headBranch, "f".repeat(40));
    for (const s of [targeted, moved, unread]) {
      assert.equal((await s.merge()).job.outcome?.reason, "merged");
      assert.equal(s.sent("repo.deleteBranch"), 0);
      assert.equal(await s.row(BRANCH_DELETE_EFFECT), null);
    }
  });

  it("dry run: plans, logs, and records and sends nothing", async () => {
    const s = scene({ mode: "dry-run" });
    const { job, queued } = await s.merge();
    assert.equal(job.outcome?.reason, "merge-dry-run");
    assert.deepEqual(queued, []);
    assert.deepEqual(s.h.host.writes(), []);
    assert.equal(await s.row(), null);
    assert.ok(s.h.events().includes("effect.would"));
  });

  it("manual mode: one comment, however often the job runs", async () => {
    const s = scene({ mode: "manual" });
    assert.equal((await s.merge()).job.outcome?.reason, "merge-marked-ready");
    await s.merge();
    assert.equal(s.sent("comments.post"), 1);
    assert.equal(s.sent("prs.merge"), 0);
    assert.equal((await s.row(READY_EFFECT))?.state, "confirmed");
  });

  it("shadow: moves as live does with every record flagged, then merges for real once live", async () => {
    const live = scene();
    const s = scene();
    s.h.mode = "shadow";
    await live.merge();
    const { job, queued } = await s.merge();
    assert.equal(job.outcome?.reason, "merge-shadowed");
    assert.deepEqual(queued, []);
    assert.deepEqual(s.h.host.writes(), []);
    assert.deepEqual(await storeState(s.h), await storeState(live.h));
    assert.equal((await s.row())?.detail?.["shadow"], true);
    assert.equal((await s.row(BRANCH_DELETE_EFFECT))?.detail?.["shadow"], true);
    assert.equal((await s.merge()).job.outcome?.reason, "merge-already-done");

    s.h.mode = "live";
    assert.equal((await s.merge()).job.outcome?.reason, "merged");
    assert.equal(s.sent("prs.merge"), 1);
    assert.equal(s.sent("repo.deleteBranch"), 1);
    const real = await s.row(MERGE_EFFECT, `${s.pr.headSha}:live`);
    assert.equal(real?.detail?.["state"], "merged");
    assert.equal(real.detail["shadow"], undefined);
  });

  it("a write mode that turns to shadow under the plan sends nothing and records no merge", async () => {
    const s = scene();
    betweenPlanAndWrite(s, () => (s.h.mode = "shadow"));
    const { job } = await s.merge();
    assert.equal(job.state, "queued", "planned again in the new mode");
    assert.equal(s.sent("prs.merge"), 0);
    assert.equal(await s.row(), null);
  });

  describe("merge queue", () => {
    const queued = (): Scene => {
      const s = scene({ mode: "queue" });
      s.h.host.enableMergeQueue(s.pr.ref.repo, s.pr.baseBranch);
      return s;
    };

    it("enqueues once and follows the entry until the queue merged it", async () => {
      const s = queued();
      const first = await s.merge();
      assert.equal(first.job.outcome?.reason, "merge-enqueued");
      assert.equal(merges(first.queued).length, 1);
      assert.equal((await s.merge()).job.outcome?.reason, "merge-queued");
      await s.h.host.prs.merge(s.pr.ref, { method: "squash", expectedHead: s.pr.headSha });
      s.h.host.setQueueState(s.pr.ref, null);
      assert.equal((await s.merge()).job.outcome?.reason, "merged");
      assert.equal(s.sent("mergeQueue.enqueue"), 1);
    });

    it("needs two looks to call a missing entry an eviction, then tells once and does not enqueue again", async () => {
      const s = queued();
      await s.merge();
      s.h.host.setQueueState(s.pr.ref, null);
      const once = await s.merge();
      assert.equal(once.job.outcome?.reason, "merge-queue-unknown");
      assert.deepEqual(notices(once.queued), []);
      assert.deepEqual(notices((await s.merge()).queued), ["queue-evicted"]);
      assert.equal((await s.row(QUEUE_FAILURE_EFFECT))?.state, "confirmed");
      assert.equal((await s.merge()).job.outcome?.reason, "merge-already-done");
      assert.equal(s.sent("mergeQueue.enqueue"), 1);
    });

    it("takes a rejected entry out, and goes back to the gate when the head moved", async () => {
      const rejected = queued();
      await rejected.merge();
      rejected.h.host.setQueueState(rejected.pr.ref, "unmergeable");
      assert.deepEqual(notices((await rejected.merge()).queued), ["queue-unmergeable"]);
      assert.equal(rejected.sent("mergeQueue.dequeue"), 1);

      const moved = queued();
      await moved.merge();
      const head = moved.h.host.pushHead(moved.pr.ref);
      const { job, queued: next } = await moved.merge();
      assert.equal(job.outcome?.reason, "head-moved");
      assert.equal(merges(next)[0]?.payload["headSha"], head);
    });

    it("reports an entry that is stuck and keeps following it", async () => {
      const s = queued();
      await s.merge();
      s.h.clock.advance(s.h.mergeConfig.queueStuckAfterMs + MINUTE);
      const { queued: next } = await s.merge();
      assert.deepEqual(notices(next), ["queue-stuck"]);
      assert.equal(merges(next).length, 1);
    });
  });
});

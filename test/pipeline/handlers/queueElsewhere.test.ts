/**
 * Another program's merge queue throws the pull request out. Manual mode,
 * with the clear check set: Hail decides whose failure it was.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { Job } from "../../../src/core/types.js";
import type { PullRequest, QueueRemovalReason } from "../../../src/forge/types.js";
import type { QueueCheckView } from "../../../src/pipeline/handlers/gateFacts.js";
import type { MergeConfig } from "../../../src/pipeline/merge/types.js";
import {
  QUEUE_FAILURE_ELSEWHERE_EFFECT,
  QUEUE_REMOVAL_HANDLED_EFFECT,
} from "../../../src/pipeline/handlers/queueElsewhere.js";
import { MONA } from "./harness.js";
import { attribute } from "../../../src/pipeline/handlers/queueElsewhereDecide.js";
import type { RunReport } from "./harness.js";
import { createStageHarness } from "./stageHarness.js";
import type { StageHarness } from "./stageHarness.js";

const BATCH = "b".repeat(40);
const PARENT = "a".repeat(40);
const HEAVY = {
  name: "heavy",
  pipelineId: "77",
  url: "https://ci.example.test/77",
  annotationsId: "5",
};

interface Scene {
  readonly h: StageHarness;
  readonly pr: PullRequest;
  readonly key: string;
  merge(): Promise<RunReport>;
  sent(op: string): number;
  head(): string;
}

function scene(config: Partial<MergeConfig> = { mode: "manual" }): Scene {
  const h = createStageHarness({ stages: { internal: "off", external: "off" } });
  h.mergeConfig = { ...h.mergeConfig, ...config };
  const pr = h.addOptedInPr();
  const key = h.threadKey(pr.ref);
  assert.ok(h.settings !== null);
  h.settings = { ...h.settings, reviewCheck: "hail/review", clearCheck: "hail/clear" };
  return {
    h,
    pr,
    key,
    head: () => h.host.peekPr(pr.ref).headSha,
    merge: async () => {
      await h.store.supersedeQueued(key, "test", ["run.merge", "run.notice"]);
      const headSha = h.host.peekPr(pr.ref).headSha;
      return h.run(h.jobFor("run.merge", pr.ref, { headSha, execute: true }, "execute"));
    },
    sent: (op) => h.host.writes().filter((call) => call.op === op).length,
  };
}

const notices = (queued: readonly Job[]): unknown[] =>
  queued.filter((job) => job.kind === "run.notice").map((job) => job.payload["reason"]);

const fixers = (queued: readonly Job[]): Job[] => queued.filter((job) => job.kind === "run.fixer");

/** A removal later than the head Hail is about to see, and the checks on its commit. */
function arm(
  s: Scene,
  parent: QueueCheckView["state"] | "missing",
  over: {
    readonly running?: boolean;
    readonly file?: boolean;
    readonly beforeRead?: () => Promise<void>;
  } = {},
): string {
  const at = new Date(s.h.clock.now().getTime() + 60_000).toISOString();
  s.h.host.setQueueRemoval(s.pr.ref, { at, reason: "checks-failed", batchSha: BATCH });
  if (parent !== "missing") s.h.host.noteCommit(s.pr.ref.repo, BATCH, [PARENT]);
  s.h.host.setAnnotations(s.pr.ref.repo, "5", []);
  const failed = over.running === true ? [] : [HEAVY];
  const batchState: QueueCheckView["state"] = over.running === true ? "pending" : "failed";
  Object.assign(s.h.stage.facts, {
    queueChecks: async (_repo: unknown, commit: string) => {
      if (over.beforeRead !== undefined) await over.beforeRead();
      if (commit === PARENT) {
        const state: QueueCheckView["state"] = parent === "missing" ? "pending" : parent;
        return Promise.resolve({
          failed: state === "failed" ? [HEAVY] : [],
          running: state === "pending",
          checks: [{ name: "heavy", state }],
        });
      }
      return Promise.resolve({
        failed,
        running: over.running === true,
        checks: [{ name: "heavy", state: batchState }],
      });
    },
  });
  if (over.file === true) {
    s.h.host.setFiles(s.pr.ref, [{ path: "src/widget.ts", status: "modified" }]);
    s.h.host.addPipeline(
      s.pr.ref.repo,
      { id: "77", key: "ci", ref: "queue", headSha: BATCH, status: "completed" },
      "FAIL .\\src\\widget.ts\n● adds the total\nAssertionError: expected 3\n",
    );
    Object.assign(s.h.stage.facts, {
      checkLog: () => ({ maxBytes: 32_768, locateSecrets: () => [] }),
    });
  }
  return at;
}

const handledKey = (s: Scene, at: string): string => `${s.head()}:${at}`;

describe("whose failure a check of the queue is", () => {
  const failed = { ...HEAVY, sourceId: "app:1", line: null, outsideCode: false };
  const there = (state: QueueCheckView["state"], sourceId: string): QueueCheckView => ({
    ...{ name: HEAVY.name, state, sourceId },
  });
  const kind = (...parent: QueueCheckView[]) => attribute([failed], new Set(), parent, false).kind;

  it("counts a pass on the parent commit only from the same producer", () => {
    assert.equal(kind(there("passed", "app:1")), "ours");
    assert.equal(kind(there("passed", "app:2")), "notice");
    assert.equal(kind(there("passed", "app:2"), there("failed", "app:1")), "skip");
  });

  it("does not guess when two results of the same check differ", () => {
    assert.equal(kind(there("passed", "app:1"), there("failed", "app:1")), "notice");
  });
});

describe("a merge queue that is not Hail's", () => {
  it("ignores a removal from before this head, and one from an earlier head", async () => {
    const old = scene();
    const at = new Date(old.h.clock.now().getTime() - 60_000).toISOString();
    old.h.host.setQueueRemoval(old.pr.ref, { at, reason: "checks-failed", batchSha: BATCH });
    assert.equal((await old.merge()).job.outcome?.reason, "merge-marked-ready");
    assert.equal(
      await old.h.effects.get(old.key, QUEUE_REMOVAL_HANDLED_EFFECT, handledKey(old, at)),
      null,
    );

    const moved = scene();
    assert.equal((await moved.merge()).job.outcome?.reason, "merge-marked-ready");
    moved.h.clock.advance(60_000);
    const removed = new Date(moved.h.clock.now().getTime()).toISOString();
    moved.h.host.noteCommit(moved.pr.ref.repo, BATCH, [PARENT]);
    Object.assign(moved.h.stage.facts, {
      queueChecks: () =>
        Promise.resolve({
          failed: [HEAVY],
          running: false,
          checks: [{ name: "heavy", state: "failed" as const }],
        }),
    });
    moved.h.host.setQueueRemoval(moved.pr.ref, {
      at: removed,
      reason: "checks-failed",
      batchSha: BATCH,
    });
    moved.h.clock.advance(60_000);
    moved.h.host.pushHead(moved.pr.ref);
    const { job, queued } = await moved.merge();
    assert.equal(job.outcome?.reason, "merge-marked-ready");
    assert.equal(fixers(queued).length, 0);
  });

  it("ignores a removal while the pull request is still in the queue", async () => {
    const s = scene();
    arm(s, "passed");
    s.h.host.setQueueState(s.pr.ref, "queued");
    assert.equal((await s.merge()).job.outcome?.reason, "merge-marked-ready");
    assert.equal(fixers(await s.h.store.list({ threadKey: s.key })).length, 0);
    s.h.host.setQueueState(s.pr.ref, null);
    assert.equal(fixers((await s.merge()).queued).length, 1);
  });

  it("handles one removal once, although the job runs twice", async () => {
    const s = scene();
    const at = arm(s, "passed");
    const first = await s.merge();
    assert.equal(fixers(first.queued).length, 1);
    assert.equal(fixers(first.queued)[0]?.payload["source"], "queue");
    assert.equal(
      (await s.h.effects.get(s.key, QUEUE_REMOVAL_HANDLED_EFFECT, handledKey(s, at)))?.state,
      "confirmed",
    );
    const second = await s.merge();
    // The fixer is still queued, so the gate treats it as a pending instruction and does not mark ready.
    assert.equal(second.job.outcome?.reason, "instruction-pending");
    const queued = await s.h.store.list({
      threadKey: s.key,
      kinds: ["run.fixer"],
      states: ["queued"],
    });
    assert.equal(queued.length, 1);
    assert.equal(queued[0]?.payload["source"], "queue");
    assert.equal(
      (await s.h.effects.get(s.key, QUEUE_FAILURE_ELSEWHERE_EFFECT, s.head()))?.detail?.["rounds"],
      1,
    );
  });

  it("queues the fixer once when the job dies after the row is recorded", async () => {
    const s = scene();
    const at = arm(s, "passed");
    const confirm = s.h.effects.confirm.bind(s.h.effects);
    s.h.effects.confirm = async (threadKey, kind, key, detail) => {
      await confirm(threadKey, kind, key, detail);
      if (kind === QUEUE_REMOVAL_HANDLED_EFFECT) throw new Error("killed");
    };
    const died = await s.merge();
    assert.notEqual(died.job.state, "done");
    assert.equal(fixers(died.queued).length, 0);
    const row = await s.h.effects.get(s.key, QUEUE_FAILURE_ELSEWHERE_EFFECT, s.head());
    assert.equal(row?.detail?.["rounds"], 1);
    assert.equal(
      (await s.h.effects.get(s.key, QUEUE_REMOVAL_HANDLED_EFFECT, handledKey(s, at)))?.state,
      "confirmed",
    );
    s.h.effects.confirm = confirm;
    const again = await s.merge();
    assert.equal(fixers(again.queued).length, 1);
    assert.equal(
      (await s.h.effects.get(s.key, QUEUE_FAILURE_ELSEWHERE_EFFECT, s.head()))?.detail?.["rounds"],
      1,
    );
  });

  it("leaves a merge, a removal by hand and a conflict to the gate", async () => {
    for (const reason of [
      "merged",
      "manual",
      "conflict",
    ] as const satisfies readonly QueueRemovalReason[]) {
      const s = scene();
      const at = new Date(s.h.clock.now().getTime() + 60_000).toISOString();
      s.h.host.setQueueRemoval(s.pr.ref, { at, reason, batchSha: BATCH });
      const { job, queued } = await s.merge();
      assert.equal(job.outcome?.reason, "merge-marked-ready", reason);
      assert.deepEqual(notices(queued), []);
      assert.equal(fixers(queued).length, 0);
      assert.equal(
        (await s.h.effects.get(s.key, QUEUE_REMOVAL_HANDLED_EFFECT, handledKey(s, at)))?.state,
        "confirmed",
      );
    }
  });

  it("asks a person once when the reason is not a failed check", async () => {
    const s = scene();
    const at = new Date(s.h.clock.now().getTime() + 60_000).toISOString();
    s.h.host.setQueueRemoval(s.pr.ref, { at, reason: "checks-timed-out" });
    const once = await s.merge();
    assert.equal(once.job.outcome?.reason, "queue-removal-unclear");
    assert.deepEqual(notices(once.queued), ["queue-removal-unclear"]);
    // A second merge must not cancel the notice that is still waiting to be posted.
    const twice = await s.h.run(
      s.h.jobFor("run.merge", s.pr.ref, { headSha: s.head(), execute: true }, "again"),
    );
    assert.equal(twice.job.outcome?.reason, "merge-marked-ready");
    assert.deepEqual(notices(twice.queued), ["queue-removal-unclear"]);
  });

  it("asks a person when the parent commit cannot be read", async () => {
    const s = scene();
    arm(s, "missing");
    const { job, queued } = await s.merge();
    assert.equal(job.outcome?.reason, "queue-removal-unclear");
    assert.equal(fixers(queued).length, 0);
  });

  it("hands the failure to the fixer when the same check passed on the parent", async () => {
    const s = scene();
    const at = arm(s, "passed");
    const { job, queued } = await s.merge();
    assert.equal(job.outcome?.reason, "queue-failure-elsewhere");
    assert.equal(fixers(queued).length, 1);
    assert.equal(
      queued.some((item) => item.kind === "run.review-check"),
      true,
    );
    const detail = (await s.h.effects.get(s.key, QUEUE_FAILURE_ELSEWHERE_EFFECT, s.head()))?.detail;
    assert.equal(detail?.["batchSha"], BATCH);
    assert.equal(detail?.["removalAt"], at);
    assert.deepEqual(detail?.["checks"], [HEAVY]);
    assert.equal(JSON.stringify(detail).includes("AssertionError"), false);
  });

  it("leaves a check that failed on the parent commit alone", async () => {
    const s = scene();
    arm(s, "failed");
    const { job, queued } = await s.merge();
    assert.equal(job.outcome?.reason, "merge-marked-ready");
    assert.deepEqual(notices(queued), []);
    assert.equal(fixers(queued).length, 0);
    assert.equal(
      s.h.log.events.some((entry) => entry.name === "merge.queue-elsewhere"),
      true,
    );
  });

  it("looks again while the parent check is still running, and not after half an hour", async () => {
    const s = scene();
    const at = arm(s, "pending");
    const waiting = await s.merge();
    assert.equal(waiting.job.outcome?.reason, "queue-removal-pending");
    assert.equal(
      await s.h.effects.get(s.key, QUEUE_REMOVAL_HANDLED_EFFECT, handledKey(s, at)),
      null,
    );
    s.h.clock.advance(31 * 60_000);
    const later = await s.merge();
    assert.equal(later.job.outcome?.reason, "queue-removal-unclear");
    assert.equal(fixers(later.queued).length, 0);
  });

  it("waits while the queue's own checks are still running", async () => {
    const s = scene();
    arm(s, "passed", { running: true });
    assert.equal((await s.merge()).job.outcome?.reason, "queue-removal-pending");
  });

  it("treats a failing file of this pull request as its own, whatever the parent says", async () => {
    const s = scene();
    arm(s, "missing", { file: true });
    const { job, queued } = await s.merge();
    assert.equal(job.outcome?.reason, "queue-failure-elsewhere");
    assert.equal(fixers(queued).length, 1);
    const detail = (await s.h.effects.get(s.key, QUEUE_FAILURE_ELSEWHERE_EFFECT, s.head()))?.detail;
    assert.equal(JSON.stringify(detail).includes("AssertionError"), false);
  });

  it("leaves a failure outside the code to the other program", async () => {
    const s = scene();
    arm(s, "passed");
    s.h.host.setBrokenOff(s.pr.ref.repo, "77", [{ name: "heavy", step: "unfinished" }]);
    const { job, queued } = await s.merge();
    assert.equal(job.outcome?.reason, "merge-marked-ready");
    assert.deepEqual(notices(queued), []);
    assert.equal(fixers(queued).length, 0);
  });

  it("starts one more round for a later removal, and asks a person at the third", async () => {
    const s = scene();
    arm(s, "passed");
    assert.equal(fixers((await s.merge()).queued).length, 1);
    const told = async (): Promise<void> => {
      await s.h.store.supersedeQueued(s.key, "test", ["run.fixer"]);
      const row = await s.h.effects.get(s.key, QUEUE_FAILURE_ELSEWHERE_EFFECT, s.head());
      assert.ok(row?.detail !== undefined && row.detail !== null);
      await s.h.effects.confirm(s.key, QUEUE_FAILURE_ELSEWHERE_EFFECT, s.head(), {
        ...row.detail,
        told: true,
      });
    };
    await told();
    const second = new Date(s.h.clock.now().getTime() + 2 * 60_000).toISOString();
    s.h.host.setQueueRemoval(s.pr.ref, { at: second, reason: "checks-failed", batchSha: BATCH });
    const again = await s.merge();
    assert.equal(fixers(again.queued).length, 1);
    assert.equal(
      (await s.h.effects.get(s.key, QUEUE_FAILURE_ELSEWHERE_EFFECT, s.head()))?.detail?.["rounds"],
      2,
    );
    await told();
    const third = new Date(s.h.clock.now().getTime() + 3 * 60_000).toISOString();
    s.h.host.setQueueRemoval(s.pr.ref, { at: third, reason: "checks-failed", batchSha: BATCH });
    const stop = await s.merge();
    assert.equal(stop.job.outcome?.reason, "queue-failure-repeated");
    assert.equal(fixers(stop.queued).length, 0);
    assert.equal(
      (await s.h.effects.get(s.key, QUEUE_FAILURE_ELSEWHERE_EFFECT, s.head()))?.detail?.["rounds"],
      2,
    );
    assert.equal(
      (await s.h.effects.get(s.key, QUEUE_FAILURE_ELSEWHERE_EFFECT, s.head()))?.detail?.["told"],
      true,
    );
  });

  it("tells a person once when the fixer's round ended without a change, and starts no other", async () => {
    const s = scene();
    arm(s, "passed");
    assert.equal(fixers((await s.merge()).queued).length, 1);
    await s.h.store.supersedeQueued(s.key, "test", ["run.fixer"]);
    const kind = QUEUE_FAILURE_ELSEWHERE_EFFECT;
    const row = await s.h.effects.get(s.key, kind, s.head());
    assert.ok(row?.detail !== undefined && row.detail !== null);
    await s.h.effects.confirm(s.key, kind, s.head(), { ...row.detail, tried: true });
    const { job, queued } = await s.merge();
    assert.equal(job.outcome?.reason, "queue-failure-open");
    assert.deepEqual([notices(queued), fixers(queued)], [["queue-failure-open"], []]);
    assert.equal((await s.h.effects.get(s.key, kind, s.head()))?.detail?.["told"], true);
  });

  it("keeps the clear check pending after it told a person, until that person says retry", async () => {
    const s = scene();
    await s.h.run(s.h.jobFor("pr.labeled", s.pr.ref));
    s.h.clock.advance(60_000);
    arm(s, "missing");
    const { queued } = await s.merge();
    assert.deepEqual(notices(queued), ["queue-removal-unclear"]);
    assert.ok(queued.some(({ kind }) => kind === "run.review-check"));
    const row = () => s.h.effects.get(s.key, QUEUE_FAILURE_ELSEWHERE_EFFECT, s.head());
    assert.equal((await row())?.detail?.["told"], true);
    const { id } = s.h.host.addComment({ kind: "pr", ...s.pr.ref }, MONA, "bot:retry");
    await s.h.run(s.h.jobFor("comment", s.pr.ref, { commentId: id }, id));
    assert.equal(await row(), null);
    const after = await s.merge();
    assert.deepEqual([notices(after.queued), fixers(after.queued)], [[], []], "judged once");
  });

  it("leaves a repository alone where no other program waits for Hail's check", async () => {
    const s = scene();
    assert.ok(s.h.settings !== null);
    const settings = { ...s.h.settings };
    Reflect.deleteProperty(settings, "clearCheck");
    s.h.settings = settings;
    arm(s, "passed");
    assert.equal(fixers((await s.merge()).queued).length, 0);
  });

  it("does not mark the removal handled when a hold appears before the write", async () => {
    const s = scene();
    // The hold is placed on the check read, after the last look and before the write.
    // Replacing lastRemoval would miss it: the write guard captured that method at setup.
    const at = arm(s, "passed", {
      beforeRead: async () => {
        await s.h.holds.place(s.key, "comment:9", "held by command", {
          id: "u-mona",
          login: "mona",
        });
      },
    });
    const { job, queued } = await s.merge();
    assert.equal(job.outcome?.reason, "hold");
    assert.equal(fixers(queued).length, 0);
    assert.equal(await s.h.effects.get(s.key, QUEUE_FAILURE_ELSEWHERE_EFFECT, s.head()), null);
    assert.equal(
      await s.h.effects.get(s.key, QUEUE_REMOVAL_HANDLED_EFFECT, handledKey(s, at)),
      null,
    );
  });

  it("writes nothing in shadow mode", async () => {
    const s = scene();
    arm(s, "passed");
    s.h.mode = "shadow";
    const { job, queued } = await s.merge();
    assert.equal(job.outcome?.reason, "merge-marked-ready");
    assert.equal(fixers(queued).length, 0);
    assert.deepEqual(notices(queued), []);
    assert.equal(s.sent("comments.post"), 0);
    assert.equal(await s.h.effects.get(s.key, QUEUE_FAILURE_ELSEWHERE_EFFECT, s.head()), null);
  });
});

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { Job, JsonObject } from "../../../src/core/types.js";
import type { PullRequest } from "../../../src/forge/types.js";
import type { GateDeps } from "../../../src/pipeline/handlers/gateFacts.js";
import { DEQUEUE_EFFECT } from "../../../src/pipeline/handlers/mergeAfter.js";
import { MERGE_EFFECT } from "../../../src/pipeline/handlers/mergeIo.js";
import type { MergeConfig } from "../../../src/pipeline/merge/types.js";
import { MONA } from "./harness.js";
import type { RunReport } from "./harness.js";
import { createStageHarness } from "./stageHarness.js";
import type { StageHarness } from "./stageHarness.js";

const BY = { id: "u-mona", login: "mona" };
const HELD = "Adds a widget.\n\nbot:hold-merge until Friday";

interface Scene {
  readonly h: StageHarness;
  readonly pr: PullRequest;
  readonly key: string;
  merge(execute?: boolean, more?: JsonObject): Promise<RunReport>;
  sent(op: string): number;
  queue(): Promise<unknown>;
}

function scene(
  config: Partial<MergeConfig> = { mode: "queue" },
  extra?: (h: StageHarness) => Partial<GateDeps>,
): Scene {
  const h = createStageHarness({ stages: { internal: "off", external: "off" } }, extra);
  h.mergeConfig = { ...h.mergeConfig, ...config };
  const pr = h.addOptedInPr();
  h.host.enableMergeQueue(pr.ref.repo, pr.baseBranch);
  const key = h.threadKey(pr.ref);
  return {
    h,
    pr,
    key,
    merge: async (execute = true, more = {}) => {
      // The harness claims the oldest job of the kind: set aside what the last run queued for it.
      await h.store.supersedeQueued(key, "test", ["run.merge", "run.notice"]);
      const payload = { headSha: pr.headSha, ...(execute ? { execute } : {}), ...more };
      return h.run(h.jobFor("run.merge", pr.ref, payload, execute ? "execute" : "gate"));
    },
    sent: (op) => h.host.writes().filter((call) => call.op === op).length,
    queue: () => h.host.need("mergeQueue").entry(pr.ref),
  };
}

const merges = (jobs: readonly Job[]): Job[] => jobs.filter((job) => job.kind === "run.merge");

const HOLDS: Readonly<Record<string, (s: Scene, round: number) => unknown>> = {
  "by command": (s, round) => s.h.holds.place(s.key, `comment:${String(round)}`, "held", BY),
  "in the description": (s) => s.h.host.editPr(s.pr.ref, { body: HELD }),
};
const lift = async (s: Scene): Promise<void> => {
  s.h.host.editPr(s.pr.ref, { body: "Adds a widget." });
  for (const { id } of await s.h.holds.active(s.key)) await s.h.holds.lift(s.key, id, BY);
};

describe("a hold just before the call", () => {
  for (const mode of ["direct", "queue", "manual"] as const) {
    it(`${mode}: a description edited after the last facts were read sends nothing`, async () => {
      // Ownership is read when the job starts, and again after the last look at the facts.
      let asked = 0;
      const s: Scene = scene({ mode }, (h) => ({
        mayAct: () => {
          asked += 1;
          if (asked === 2) s.h.host.editPr(s.pr.ref, { body: HELD });
          return Promise.resolve({ allowed: true, epoch: h.epoch });
        },
      }));
      const { job, queued } = await s.merge();
      assert.equal(asked, 2);
      assert.equal(job.outcome?.reason, "hold");
      assert.equal(merges(queued)[0]?.payload["execute"], undefined, "the gate says why");
      for (const op of ["prs.merge", "mergeQueue.enqueue", "comments.create"]) {
        assert.equal(s.sent(op), 0, op);
      }
      assert.equal(await s.h.effects.get(s.key, MERGE_EFFECT, s.pr.headSha), null);
    });
  }
});

describe("a hold on a pull request in the merge queue", () => {
  for (const [where, place] of Object.entries(HOLDS)) {
    it(`${where}: takes it out, tells once, and queues it again when the hold is lifted`, async () => {
      const s = scene();
      for (const round of [1, 2]) {
        assert.equal((await s.merge()).job.outcome?.reason, "merge-enqueued");
        s.h.clock.advance(60_000);
        await place(s, round);
        const { job } = await s.merge();
        assert.equal(job.outcome?.reason, "hold");
        assert.equal(await s.queue(), null);
        assert.equal(s.sent("mergeQueue.dequeue"), round);
        const gate = await s.merge(false);
        const notices = gate.queued.filter((next) => next.kind === "run.notice");
        assert.deepEqual(
          notices.map((next) => next.payload["reason"]),
          ["hold"],
        );
        assert.deepEqual(merges(gate.queued), []);
        await lift(s);
      }
      assert.equal(s.sent("mergeQueue.enqueue"), 2);
    });
  }

  it("keeps the merge record and looks again while the entry is still there", async () => {
    const s = scene();
    await s.merge();
    s.h.host.editPr(s.pr.ref, { body: HELD });
    const confirm = s.h.effects.confirm.bind(s.h.effects);
    s.h.effects.confirm = (threadKey, kind, ...rest) => {
      if (kind === DEQUEUE_EFFECT) s.h.host.setQueueState(s.pr.ref, "locked");
      return confirm(threadKey, kind, ...rest);
    };
    const { job, queued } = await s.merge();
    assert.equal(job.outcome?.reason, "merge-queue-unknown");
    assert.equal(merges(queued)[0]?.payload["execute"], true);
    const row = await s.h.effects.get(s.key, MERGE_EFFECT, s.pr.headSha);
    assert.equal(row?.detail?.["state"], "requested");
  });

  it("holds that cannot be read count as a hold after a few reads, and nobody is told of one", async () => {
    const s = scene();
    await s.merge();
    const active = s.h.holds.active.bind(s.h.holds);
    s.h.holds.active = () => Promise.reject(new Error("connection refused"));
    let payload: JsonObject = {};
    for (const read of [1, 2]) {
      const { job, queued } = await s.merge(true, payload);
      assert.equal(job.outcome?.reason, "hold-unreadable");
      assert.notEqual(await s.queue(), null, "still there while it is read again");
      const [next] = merges(queued);
      assert.equal(next?.payload["unreadHolds"], read);
      const wait = (next?.availableAt.getTime() ?? Infinity) - s.h.clock.now().getTime();
      assert.ok(wait <= 5_000, "within seconds");
      payload = next?.payload ?? {};
    }
    const last = await s.merge(true, payload);
    assert.equal(last.job.outcome?.reason, "hold-unreadable");
    assert.equal(await s.queue(), null);
    const gate = await s.merge(false);
    for (const { queued } of [last, gate]) {
      assert.ok(queued.every((next) => next.kind !== "run.notice"));
    }
    s.h.holds.active = active;
    assert.equal((await s.merge(false)).job.outcome?.reason, "gate-pass");
    assert.equal((await s.merge()).job.outcome?.reason, "merge-enqueued");
    assert.equal(s.sent("mergeQueue.enqueue"), 2);
  });

  it("a holds store that answers again in time leaves the entry where it is", async () => {
    const s = scene();
    await s.merge();
    assert.equal((await s.merge(true, { unreadHolds: 2 })).job.outcome?.reason, "merge-queued");
    assert.notEqual(await s.queue(), null);
  });

  it("a removal the code host refuses is tried again soon", async () => {
    const s = scene();
    await s.merge();
    s.h.host.editPr(s.pr.ref, { body: HELD });
    s.h.host.fail("mergeQueue.dequeue", "forbidden", { times: 2 });
    for (let i = 0; i < 2; i += 1) {
      const { job, queued } = await s.merge();
      assert.equal(job.outcome?.reason, "merge-queue-unknown");
      assert.equal(merges(queued).length, 1);
    }
    assert.equal((await s.merge()).job.outcome?.reason, "hold");
    assert.equal(await s.queue(), null);
  });

  it("does not call a merge that was faster a hold", async () => {
    const s = scene();
    await s.merge();
    s.h.host.editPr(s.pr.ref, { body: HELD });
    const reserve = s.h.effects.reserve.bind(s.h.effects);
    s.h.effects.reserve = async (threadKey, kind, ...rest) => {
      if (kind !== DEQUEUE_EFFECT) return reserve(threadKey, kind, ...rest);
      await s.h.host.prs.merge(s.pr.ref, { method: "squash", expectedHead: s.pr.headSha });
      s.h.host.setQueueState(s.pr.ref, null);
      return reserve(threadKey, kind, ...rest);
    };
    assert.equal((await s.merge()).job.outcome?.reason, "merge-queue-unknown");
    assert.equal((await s.merge()).job.outcome?.reason, "merged");
  });

  it("is looked at now, not at the next planned look: after a comment and after an edit", async () => {
    for (const how of ["comment", "edit"] as const) {
      const s = scene();
      await s.h.run(s.h.jobFor("pr.labeled", s.pr.ref));
      s.h.clock.advance(60_000);
      await s.merge();
      const queuedJobs = async (): Promise<Job[]> =>
        merges(await s.h.store.list({ states: ["queued"] }));
      const planned = (await queuedJobs())[0]?.availableAt.getTime() ?? 0;
      assert.ok(planned > s.h.clock.now().getTime());
      if (how === "comment") {
        const target = { kind: "pr" as const, ...s.pr.ref };
        const { id } = s.h.host.addComment(target, MONA, "bot:hold-merge");
        await s.h.run(s.h.jobFor("comment", s.pr.ref, { commentId: id }));
      } else {
        s.h.host.editPr(s.pr.ref, { body: HELD });
        await s.h.run(s.h.jobFor("pr.edited", s.pr.ref));
      }
      const next = await queuedJobs();
      assert.equal(next.length, 1, how);
      assert.equal(next[0]?.payload["execute"], true, how);
      assert.ok((next[0]?.availableAt.getTime() ?? planned) <= s.h.clock.now().getTime(), how);
    }
  });
});

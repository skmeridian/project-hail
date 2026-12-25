import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { Job, JsonObject } from "../../../src/core/types.js";
import type { PullRequest } from "../../../src/forge/types.js";
import { MERGE_EFFECT } from "../../../src/pipeline/handlers/mergeIo.js";
import { MONA } from "./harness.js";
import type { RunReport } from "./harness.js";
import { createStageHarness } from "./stageHarness.js";
import type { StageHarness } from "./stageHarness.js";

interface Scene {
  readonly h: StageHarness;
  readonly pr: PullRequest;
  readonly key: string;
  /** Runs the job that follows the entry. */
  look(more?: JsonObject): Promise<RunReport>;
  queued(): Promise<boolean>;
  sent(op: string): number;
}

/** A pull request that Hail put into the merge queue a minute ago. */
async function inQueue(epoch?: () => number): Promise<Scene> {
  const h = createStageHarness({ stages: { internal: "off", external: "off" } }, (own) => ({
    mayAct: () => Promise.resolve({ allowed: true, epoch: epoch?.() ?? own.epoch }),
  }));
  h.mergeConfig = { ...h.mergeConfig, mode: "queue" };
  const pr = h.addOptedInPr();
  h.host.enableMergeQueue(pr.ref.repo, pr.baseBranch);
  await h.run(h.jobFor("pr.labeled", pr.ref));
  const key = h.threadKey(pr.ref);
  const s: Scene = {
    h,
    pr,
    key,
    look: async (more = {}) => {
      // The harness claims the oldest job of the kind: set aside what the last run queued for it.
      await h.store.supersedeQueued(key, "test", ["run.merge", "run.notice"]);
      const payload = { headSha: pr.headSha, execute: true, ...more };
      return h.run(h.jobFor("run.merge", pr.ref, payload, "execute"));
    },
    queued: async () => (await h.host.need("mergeQueue").entry(pr.ref)) !== null,
    sent: (op) => h.host.writes().filter((call) => call.op === op).length,
  };
  assert.equal((await s.look()).job.outcome?.reason, "merge-enqueued");
  h.clock.advance(60_000);
  return s;
}

const unlabel = (s: Scene): unknown => s.h.host.editPr(s.pr.ref, { labels: [] });
const STOPS: Readonly<Record<string, (s: Scene) => unknown>> = {
  "no-consent": unlabel,
  shadow: (s) => (s.h.mode = "shadow"),
  "kill-switch": (s) => (s.h.world.killSwitch = true),
};
const kinds = (jobs: readonly Job[]): string[] => jobs.map((job) => job.kind);
const row = (s: Scene): Promise<{ detail: JsonObject | null } | null> =>
  s.h.effects.get(s.key, MERGE_EFFECT, s.pr.headSha);

describe("Hail's entry in the merge queue after a stop", () => {
  for (const [reason, stop] of Object.entries(STOPS)) {
    it(`${reason}: is taken out, and that is the only write`, async () => {
      const s = await inQueue();
      const before = s.h.host.writes().length;
      await stop(s);
      const { job, queued } = await s.look();
      assert.equal(job.outcome?.reason, reason);
      assert.equal(await s.queued(), false);
      assert.deepEqual(
        s.h.host
          .writes()
          .slice(before)
          .map((call) => call.op),
        ["mergeQueue.dequeue"],
      );
      assert.equal(await row(s), null, "the head may be queued again later");
      assert.deepEqual(kinds(queued), reason === "no-consent" ? [] : ["run.merge"]);
    });

    it(`${reason}: somebody else's entry and one of unknown origin stay`, async () => {
      for (const enqueuedBy of [{ login: "bob", id: "u-bob" }, { login: "hail-bot[bot]" }, null]) {
        const s = await inQueue();
        s.h.host.setEnqueuer(s.pr.ref, enqueuedBy);
        await stop(s);
        await s.look();
        assert.equal(s.sent("mergeQueue.dequeue"), 0);
        assert.equal(await s.queued(), true);
      }
    });

    it(`${reason}: a merge that was faster is recorded as a merge`, async () => {
      const s = await inQueue();
      await s.h.host.prs.merge(s.pr.ref, { method: "squash", expectedHead: s.pr.headSha });
      s.h.host.setQueueState(s.pr.ref, null);
      await stop(s);
      const { job, queued } = await s.look();
      assert.equal(job.outcome?.reason, "merged");
      assert.equal((await row(s))?.detail?.["state"], "merged");
      assert.deepEqual(queued, []);
      assert.equal(s.sent("mergeQueue.dequeue"), 0);
    });

    it(`${reason}: a removal that keeps failing is told once and tried again`, async () => {
      const s = await inQueue();
      await stop(s);
      s.h.host.fail("mergeQueue.dequeue", "forbidden");
      const reasons: unknown[] = [];
      let more: JsonObject = {};
      for (let i = 0; i < 4; i += 1) {
        const { job, queued } = await s.look(more);
        assert.equal(job.outcome?.reason, "queue-not-left");
        const next = queued.find((other) => other.kind === "run.merge");
        assert.ok(next !== undefined, "Hail keeps trying");
        more = next.payload;
        const told = queued.filter((other) => other.kind === "run.notice");
        reasons.push(...told.map((other) => other.payload["reason"]));
      }
      assert.deepEqual(reasons, ["queue-not-left"]);
      assert.ok(s.sent("mergeQueue.dequeue") + s.h.host.callsTo("mergeQueue.dequeue").length > 1);
      assert.equal((await row(s))?.detail?.["state"], "requested");
    });
  }

  it("an instance that lost the repository writes nothing", async () => {
    let epoch = 1;
    let reads = 0;
    const s = await inQueue(() => {
      reads += 1;
      return reads > 1 ? epoch : 1;
    });
    unlabel(s);
    reads = 0;
    epoch = 2;
    const { job } = await s.look();
    assert.equal(job.outcome?.reason, "not-owned");
    assert.equal(await s.queued(), true);
    assert.equal(s.sent("mergeQueue.dequeue"), 0);
  });

  it("writes that are off stay off", async () => {
    const s = await inQueue();
    s.h.mode = "off";
    await s.look();
    assert.equal(s.sent("mergeQueue.dequeue"), 0);
  });

  it("a removed label and an `off` command look at once, whatever the head is by then", async () => {
    for (const how of ["label", "label and push", "comment"] as const) {
      const s = await inQueue();
      if (how === "label and push") s.h.host.pushHead(s.pr.ref);
      unlabel(s);
      if (how === "comment") {
        const { id } = s.h.host.addComment({ kind: "pr", ...s.pr.ref }, MONA, "bot:off");
        await s.h.run(s.h.jobFor("comment", s.pr.ref, { commentId: id }));
      } else {
        await s.h.run(s.h.jobFor("pr.unlabeled", s.pr.ref));
      }
      const left = await s.h.store.list({ states: ["queued"] });
      assert.deepEqual(kinds(left), ["run.merge"], how);
      assert.equal(left[0]?.payload["headSha"], s.pr.headSha, how);
      assert.ok((left[0]?.availableAt.getTime() ?? Infinity) <= s.h.clock.now().getTime(), how);
    }
  });
});

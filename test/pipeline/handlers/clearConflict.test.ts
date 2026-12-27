/**
 * A conflict with the base branch while Hail's check tells another merger that
 * nothing holds the pull request back, whatever the gate waits for.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { Job, JobKind } from "../../../src/core/types.js";
import type { PullRequest } from "../../../src/forge/types.js";
import { ON_MAIN } from "../../fakes/reviewedBase.js";
import { BOB, MONA } from "./harness.js";
import type { RunReport } from "./harness.js";
import { createStageHarness } from "./stageHarness.js";
import type { StageHarness } from "./stageHarness.js";

const CLEAR = "hail/clear";

interface Scene {
  readonly h: StageHarness;
  readonly pr: PullRequest;
  readonly key: string;
  run(kind: JobKind, payload?: Record<string, string>): Promise<RunReport>;
  /** One regular look, with nothing else queued. What it queued. */
  look(): Promise<JobKind[]>;
  conflict(): void;
  /** The newest state of the check. */
  says(): string | undefined;
}

/** Reviewed and passed, in manual mode, with the check for another merger. */
async function reviewed(prepare: (h: StageHarness) => void = () => undefined): Promise<Scene> {
  const settings = { reviewCheck: "hail/review", clearCheck: CLEAR };
  const h = createStageHarness({ stages: { internal: "required", external: "off" }, settings });
  h.gateConfig = { ...h.gateConfig, internalReview: "required", allowUnreviewed: false };
  h.mergeConfig = { ...h.mergeConfig, mode: "manual" };
  prepare(h);
  const pr = h.addOptedInPr();
  const key = h.threadKey(pr.ref);
  let count = 0;
  const run = (kind: JobKind, payload: Record<string, string> = {}): Promise<RunReport> => {
    count += 1;
    h.clock.advance(15_000);
    return h.run(h.jobFor(kind, pr.ref, payload, `t${String(count)}`));
  };
  await run("pr.opened");
  await h.verdicts.record({
    ...{ threadKey: key, headSha: pr.headSha, source: "internal", verdict: "pass" },
    ...{ cycle: 1, detail: ON_MAIN },
  });
  await h.store.supersedeQueued(key, "test");
  return {
    ...{ h, pr, key, run },
    look: async () => {
      await h.store.supersedeQueued(key, "test");
      h.clock.advance(10 * 60_000);
      const { queued } = await run("run.review-check");
      return queued.map(({ kind }: Job) => kind);
    },
    conflict: () =>
      h.host.setMergeability(pr.ref, { conflicts: "conflicting", hostVerdict: "blocked" }),
    says: () =>
      h.host
        .callsTo("checks.publishOwn")
        .map(({ args }) => args[1] as { name: string; state: string })
        .filter(({ name }) => name === CLEAR)
        .at(-1)?.state,
  };
}

const needsApproval = (h: StageHarness): void => {
  const asks = { approvals: 1, extraForBotAuthor: false, codeOwners: false };
  const terms = { ...asks, methods: null, queue: false, signed: false };
  h.world.hostRules = {
    ...{ state: "read", hidden: null, unsigned: null },
    sources: [{ rules: [], mayBypass: false, confirmable: true, terms }],
    lastPusher: { ok: true, value: BOB },
  };
};

const waits = async ({ h, key }: Scene): Promise<unknown[]> =>
  (await h.waits.list(key)).map(({ reason, expiresAt }) => [reason, expiresAt]);

describe("a conflict while Hail's check says that nothing is in the way", () => {
  it("is settled although the gate waits for an approval, and nobody is told", async () => {
    const s = await reviewed(needsApproval);
    await s.run("run.merge", { headSha: s.pr.headSha });
    const parked = await waits(s);
    assert.match(JSON.stringify(parked), /approvals-missing/u);
    assert.equal(s.says(), "success");
    assert.deepEqual(await s.look(), [], "there is no conflict yet");

    s.conflict();
    assert.deepEqual(await s.look(), ["run.resolve-conflict"]);
    assert.deepEqual(await s.look(), [], "once for a head and a base commit");
    assert.deepEqual(await waits(s), parked, "the wait of the gate stays as it is");

    s.h.host.setBranch(s.pr.ref.repo, s.pr.baseBranch, "c".repeat(40));
    assert.deepEqual(await s.look(), ["run.resolve-conflict"], "the base moved on");
  });

  it("is settled although a person was told about an open thread", async () => {
    const s = await reviewed();
    s.h.host.addThread(s.pr.ref, { author: MONA });
    const { job } = await s.run("run.merge", { headSha: s.pr.headSha });
    assert.equal(job.outcome?.reason, "threads-unresolved");
    assert.equal(s.says(), "success");
    s.conflict();
    assert.deepEqual(await s.look(), ["run.resolve-conflict"]);
  });

  it("is left alone under a hold", async () => {
    const s = await reviewed(needsApproval);
    await s.run("run.merge", { headSha: s.pr.headSha });
    const { id } = s.h.host.addComment({ kind: "pr", ...s.pr.ref }, MONA, "bot:hold");
    await s.run("comment", { commentId: id });
    s.conflict();
    assert.ok(!(await s.look()).includes("run.resolve-conflict"));
    assert.equal(s.says(), "pending");
  });

  it("is left alone while another step is queued, in a merge queue, and once it is merged", async () => {
    const s = await reviewed(needsApproval);
    await s.run("run.merge", { headSha: s.pr.headSha });
    s.conflict();
    await s.h.store.enqueue(s.h.jobFor("run.fixer", s.pr.ref, { headSha: s.pr.headSha }, "fix"));
    const busy = await s.run("run.review-check");
    assert.ok(!busy.queued.some(({ kind }) => kind === "run.resolve-conflict"));
    s.h.host.editPr(s.pr.ref, { state: "merged" }, MONA);
    assert.deepEqual(await s.look(), []);
  });
});

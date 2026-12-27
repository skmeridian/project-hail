import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { PullRequest } from "../../../src/forge/types.js";
import { readable, unreadable } from "../../../src/pipeline/types.js";
import { reviewCheckState } from "../../../src/pipeline/handlers/reviewCheck.js";
import type { ChainVerdict } from "../../../src/reviewers/types.js";
import { context, HEAD, passingSnapshot } from "../gate/fixtures.js";
import { OWN_SOURCE } from "../../fakes/codeHost/repoServices.js";
import { ON_MAIN } from "../../fakes/reviewedBase.js";
import type { RunReport } from "./harness.js";
import { createStageHarness } from "./stageHarness.js";
import type { StageHarness } from "./stageHarness.js";

const NAME = "hail/review";

interface Scene {
  readonly h: StageHarness;
  readonly pr: PullRequest;
  verdict(verdict: "pass" | "changes"): Promise<void>;
  gate(head?: string): Promise<RunReport>;
  /** What Hail published, as `state@commit`, in order. */
  published(): string[];
}

function scene(
  settings: { readonly reviewCheck?: string } = { reviewCheck: NAME },
  external: "off" | "advisory" = "off",
): Scene {
  const h = createStageHarness({ stages: { internal: "required", external }, settings });
  h.gateConfig = { ...h.gateConfig, internalReview: "required", allowUnreviewed: false };
  const pr = h.addOptedInPr();
  let cycle = 0;
  return {
    h,
    pr,
    verdict: (verdict) =>
      h.verdicts.record({
        ...{ threadKey: h.threadKey(pr.ref), headSha: pr.headSha, source: "internal", verdict },
        ...{ cycle: (cycle += 1), detail: ON_MAIN },
      }),
    gate: async (headSha = pr.headSha) => {
      await h.store.supersedeQueued(h.threadKey(pr.ref), "test", ["run.merge"]);
      return h.run(h.jobFor("run.merge", pr.ref, { headSha }));
    },
    published: () =>
      h.host.callsTo("checks.publishOwn").map(({ args }) => {
        const check = args[1] as { state: string; sha: string };
        return `${check.state}@${check.sha === pr.headSha ? "head" : check.sha}`;
      }),
  };
}

describe("what Hail's own check says", () => {
  const passed = passingSnapshot();
  const inputs = context().inputs;
  const state = (over: Partial<typeof passed>, external: "off" | "advisory" | "required") =>
    reviewCheckState({ ...passed, ...over }, inputs, { external });
  const internal = (verdict: "pass" | "changes", headSha = HEAD) => ({
    internalVerdict: readable({
      ...{ threadKey: "octo-org/widgets#7", source: "internal", verdict, headSha },
      ...{ cycle: 1, recordedAt: new Date(0), detail: ON_MAIN },
    }),
  });
  const external = (verdict: ChainVerdict | null) => ({
    ...internal("pass"),
    externalVerdict: readable(verdict),
  });

  it("is a success only for an internal pass at exactly this commit", () => {
    assert.equal(state(internal("pass"), "off"), "success");
    assert.equal(state(internal("pass", "e".repeat(40)), "off"), "pending");
    assert.equal(state({ internalVerdict: readable(null) }, "off"), "pending");
    assert.equal(state(internal("changes"), "off"), "failure");
  });

  it("asks for the external review where it is required, at this commit too", () => {
    const changes: ChainVerdict = { kind: "changes", at: HEAD, findings: [] };
    const approved = (at: string): ChainVerdict => ({ kind: "approved", at, by: ["helper"] });
    assert.equal(state(external(approved(HEAD)), "required"), "success");
    assert.equal(state(external(approved("e".repeat(40))), "required"), "pending");
    assert.equal(state(external(null), "required"), "pending");
    assert.equal(state(external(changes), "required"), "failure");
    assert.equal(state(external(changes), "advisory"), "success");
  });

  it("says nothing new when the answer could not be read", () => {
    const lost = unreadable("unreadable", "error");
    assert.equal(state({ internalVerdict: lost }, "off"), null);
    assert.equal(state({ ...internal("pass"), externalVerdict: lost }, "required"), null);
    assert.equal(state({ ...internal("changes"), externalVerdict: lost }, "required"), "failure");
  });
});

describe("publishing Hail's own check", () => {
  it("publishes nothing unless the repository asks for it", async () => {
    const s = scene({});
    await s.verdict("pass");
    assert.equal((await s.gate()).job.outcome?.reason, "gate-pass");
    assert.deepEqual(s.published(), []);
  });

  it("publishes the pass before the merge is queued, once, and only for the head", async () => {
    const s = scene();
    await s.gate();
    assert.deepEqual(s.published(), ["pending@head"]);
    await s.verdict("pass");
    const { job, queued } = await s.gate();
    assert.equal(job.outcome?.reason, "gate-pass");
    assert.ok(queued.some((next) => next.payload["execute"] === true));
    await s.gate();
    assert.deepEqual(s.published(), ["pending@head", "success@head"]);
  });

  it("takes a pass back when a later review of the same commit asks for changes", async () => {
    const s = scene();
    await s.verdict("pass");
    await s.gate();
    await s.verdict("changes");
    await s.gate();
    await s.verdict("pass");
    await s.gate();
    assert.deepEqual(s.published(), ["success@head", "failure@head", "success@head"]);
  });

  it("needs a review of its own for a new commit, whatever an advisory reviewer says there", async () => {
    for (const said of ["changes", "pass"] as const) {
      const s = scene({ reviewCheck: NAME }, "advisory");
      await s.verdict("pass");
      await s.gate();
      assert.deepEqual(s.published(), ["success@head"]);
      const head = s.h.host.pushHead(s.pr.ref, "c".repeat(40));
      await s.h.verdicts.record({
        ...{ threadKey: s.h.threadKey(s.pr.ref), headSha: head, source: "helper", verdict: said },
        ...{ cycle: 1, detail: ON_MAIN },
      });
      await s.gate(head);
      const [run] = await s.h.host.checks.atCommit(s.pr.ref.repo, head);
      assert.equal(run?.status, "in_progress", said);
      await s.h.run(s.h.jobFor("run.review-check", s.pr.ref, { first: true }));
      assert.deepEqual(s.published(), ["success@head", `pending@${head}`], said);
    }
  });

  it("is not fooled by another producer's check of the same name", async () => {
    const s = scene();
    s.h.host.setCheck(s.pr.ref.repo, s.pr.headSha, {
      ...{ name: NAME, status: "completed", conclusion: "success" },
      ...{ sourceId: "app:9999", headSha: s.pr.headSha },
    });
    await s.verdict("pass");
    await s.gate();
    assert.deepEqual(s.published(), ["success@head"]);
    const runs = await s.h.host.checks.atCommit(s.pr.ref.repo, s.pr.headSha);
    assert.deepEqual(runs.map((run) => run.sourceId).sort(), [OWN_SOURCE, "app:9999"]);
  });

  it("writes nothing in shadow mode, and publishes for real once live", async () => {
    const s = scene();
    s.h.mode = "shadow";
    await s.verdict("pass");
    await s.gate();
    assert.deepEqual(s.published(), []);
    assert.deepEqual(s.h.host.callsTo("checks.ownSource"), [], "it does not even look");
    s.h.mode = "live";
    await s.gate();
    assert.deepEqual(s.published(), ["success@head"]);
  });

  it("writes nothing without consent", async () => {
    const s = scene();
    await s.verdict("pass");
    await s.h.host.labels?.remove({ kind: "pr", ...s.pr.ref }, [...s.pr.labels]);
    await s.gate();
    assert.deepEqual(s.published(), []);
  });

  it("reads consent again right before the write", async () => {
    const s = scene();
    await s.verdict("pass");
    // The gate asks for its rules after it has read the facts, consent among them.
    const { gateConfig } = s.h;
    Object.defineProperty(s.h, "gateConfig", {
      get: () => {
        void s.h.host.labels?.remove({ kind: "pr", ...s.pr.ref }, [...s.pr.labels]);
        return gateConfig;
      },
    });
    await s.gate();
    assert.deepEqual(s.published(), [], "the label went after the gate had read it");
  });

  it("does not merge as if the check stood when the code host refuses it, and says what to do", async () => {
    const s = scene();
    s.h.host.fail("checks.publishOwn", "forbidden");
    await s.verdict("pass");
    const { job, queued } = await s.gate();
    assert.equal(job.outcome?.reason, "review-check-not-published");
    assert.equal(queued.filter((next) => next.payload["execute"] === true).length, 0);
    const [notice] = queued.filter((next) => next.kind === "run.notice");
    assert.match(JSON.stringify(notice?.payload), /Checks: write/u);
    assert.ok(s.h.events().includes("checks.publish-refused"));
  });

  it("goes on with its work after a refusal while the reviews are not done", async () => {
    const s = scene();
    s.h.host.fail("checks.publishOwn", "forbidden");
    const { queued } = await s.gate();
    assert.ok(queued.some((next) => next.kind === "run.internal-review"));
  });
});

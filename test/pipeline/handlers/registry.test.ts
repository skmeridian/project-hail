import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { JOB_KINDS } from "../../../src/core/types.js";
import type { JobKind } from "../../../src/core/types.js";
import { HANDLER_FACTORIES, UNHANDLED_REASON } from "../../../src/pipeline/handlers/registry.js";
import { notImplemented, registerHandlers } from "../../../src/pipeline/handlers/registry.js";
import { firstStage, stageAfter, stepJob } from "../../../src/pipeline/handlers/stages.js";
import { createHarness } from "./harness.js";

describe("handler registry", () => {
  it("registers exactly one handler for every job kind", () => {
    const registry = registerHandlers(createHarness().deps);
    assert.deepEqual([...registry.kinds()].sort(), [...JOB_KINDS].sort());
    assert.deepEqual(Object.keys(HANDLER_FACTORIES).sort(), [...JOB_KINDS].sort());
  });

  it("ends a kind nobody implements as ignored/unhandled with a log event, never as done", async () => {
    const kind: JobKind = "reconcile.repo";
    const harness = createHarness({ factories: { [kind]: notImplemented(kind) } });
    const pr = harness.addOptedInPr();
    const report = await harness.run(harness.jobFor(kind, pr.ref));
    assert.equal(report.result, "ignored");
    assert.equal(report.job.state, "done");
    assert.equal(report.job.outcome?.kind, "ignored");
    assert.equal(report.job.outcome?.reason, UNHANDLED_REASON);
    const logged = harness.log.events.filter((entry) => entry.name === "handler.unhandled");
    assert.equal(logged.length, 1);
    assert.equal(logged[0]?.fields["kind"], kind);
    assert.deepEqual(harness.host.writes(), []);
  });

  it("runs a replaced handler through the real job runner and stores its follow-ups with the ending", async () => {
    const harness = createHarness({
      factories: {
        "pr.opened": (deps) => (ctx) =>
          Promise.resolve({
            kind: "done",
            summary: `routed by ${deps.forges.defaultForgeId}`,
            followUps: [stepJob("run.merge", ctx.job.threadKey, "abc123")],
          }),
      },
    });
    const pr = harness.addOptedInPr();
    const report = await harness.run(harness.jobFor("pr.opened", pr.ref));
    assert.equal(report.result, "done");
    assert.equal(report.job.outcome?.summary, "routed by main");
    assert.deepEqual(
      report.queued.map((job) => [job.kind, job.threadKey, job.payload]),
      [["run.merge", harness.threadKey(pr.ref), { headSha: "abc123" }]],
    );
  });

  it("builds an opted-in pull request whose consent reads as granted", async () => {
    const harness = createHarness();
    const pr = harness.addOptedInPr();
    assert.equal((await harness.deps.readConsent(pr.ref)).reason, "granted");
    harness.host.editPr(pr.ref, { labels: [] });
    assert.equal((await harness.deps.readConsent(pr.ref)).reason, "not-opted-in");
  });
});

describe("stage order", () => {
  it("picks the first stage configuration leaves on, and never one it turned off", () => {
    assert.equal(firstStage({ internal: "required", external: "required" }), "run.internal-review");
    assert.equal(firstStage({ internal: "advisory", external: "off" }), "run.internal-review");
    assert.equal(firstStage({ internal: "off", external: "advisory" }), "run.external-review");
    assert.equal(firstStage({ internal: "off", external: "off" }), "run.merge");
  });

  it("moves to the next enabled stage and ends after the gate", () => {
    const both = { internal: "required", external: "required" } as const;
    const noExternal = { internal: "required", external: "off" } as const;
    assert.equal(stageAfter("run.internal-review", both), "run.external-review");
    assert.equal(stageAfter("run.internal-review", noExternal), "run.merge");
    assert.equal(stageAfter("run.external-review", both), "run.merge");
    assert.equal(stageAfter("run.merge", both), null);
  });

  it("keys a step without the head so a newer head replaces a queued step", () => {
    assert.deepEqual(stepJob("run.fixer", "octo-org/widgets#7", "abc"), {
      kind: "run.fixer",
      threadKey: "octo-org/widgets#7",
      dedupeKey: "octo-org/widgets#7:run.fixer",
      payload: { headSha: "abc" },
    });
  });
});

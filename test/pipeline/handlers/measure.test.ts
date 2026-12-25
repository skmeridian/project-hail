import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { canRun, TransientError } from "../../../src/core/types.js";
import type { LoopVerdict } from "../../../src/pipeline/handlers/deps.js";
import { createStageHarness } from "./stageHarness.js";

/** An opted-in pull request of a repository with these review stages, and what each question was. */
function scene(external: "required" | "advisory" | "off" = "required", internal = "off") {
  const stages = { internal, external } as { internal: "off" | "required"; external: "required" };
  const h = createStageHarness({ stages });
  const pr = h.addOptedInPr();
  const asked: (true | undefined)[] = [];
  const governed = (answer: LoopVerdict): void => {
    h.governor = ({ step, planning }) => {
      assert.equal(step, "external");
      asked.push(planning);
      return answer;
    };
  };
  const run = async (kind: "pr.opened" | "run.measure" | "run.merge") => {
    const { job, queued, result } = await h.run(h.jobFor(kind, pr.ref));
    return { result, reason: job.outcome?.reason, next: queued.map((item) => item.kind) };
  };
  return { h, pr, asked, governed, run };
}

const CONTINUE = { action: "continue" } as const;

describe("measuring before an external review", () => {
  it("needs a workspace and no agent", () => {
    assert.ok(!canRun("run.measure", new Set()));
    assert.ok(canRun("run.measure", new Set(["workspace"])));
  });

  it("is planned when no size is stored, and left out when one is", async () => {
    for (const [answer, next] of [
      [{ ...CONTINUE, unmeasured: true }, "run.measure"],
      [CONTINUE, "run.external-review"],
    ] as const) {
      const s = scene();
      s.governed(answer);
      assert.deepEqual((await s.run("pr.opened")).next, [next]);
      assert.deepEqual(s.asked, [true]);
    }
  });

  it("the gate routes the same way, and never measures after an internal review", async () => {
    for (const [internal, next] of [
      ["off", "run.measure"],
      ["required", "run.external-review"],
    ] as const) {
      const s = scene("required", internal);
      s.h.gateConfig = { ...s.h.gateConfig, externalReview: "required" };
      s.governed({ ...CONTINUE, unmeasured: true });
      assert.deepEqual((await s.run("run.merge")).next, [next]);
    }
  });

  it("asks without `planning`, then hands over to the external review", async () => {
    const s = scene();
    s.governed(CONTINUE);
    assert.deepEqual((await s.run("run.measure")).next, ["run.external-review"]);
    assert.deepEqual(s.asked, [undefined], "this question is the one that measures");
    assert.equal(s.h.host.writes().length, 0);
  });

  it("a change that is too large ends in one notice, and nobody is asked", async () => {
    const stop = { action: "stop", reason: "limit-pr-max-files", detail: "Too many." } as const;
    const s = scene();
    s.governed(stop);
    assert.deepEqual((await s.run("run.measure")).next, ["run.notice"]);
    const advisory = scene("advisory");
    advisory.governed(stop);
    assert.deepEqual((await advisory.run("run.measure")).next, ["run.merge"]);
  });

  it("does not go on when the change cannot be measured or consent is gone", async () => {
    const s = scene();
    s.h.governor = () => Promise.reject(new TransientError("no checkout"));
    const failed = await s.run("run.measure");
    assert.equal(failed.result, "retry");
    assert.deepEqual(failed.next, ["run.measure"]);
    const t = scene();
    t.governed(CONTINUE);
    t.h.host.editPr(t.pr.ref, { labels: [] });
    assert.deepEqual((await t.run("run.measure")).next, []);
    assert.deepEqual(t.asked, []);
  });

  it("goes to the gate when the stage was switched off meanwhile", async () => {
    assert.deepEqual((await scene("off").run("run.measure")).next, ["run.merge"]);
  });
});

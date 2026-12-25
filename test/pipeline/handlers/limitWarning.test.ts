import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { TransientError } from "../../../src/core/types.js";
import { announceWarnings } from "../../../src/pipeline/handlers/limitWarning.js";
import { createHarness } from "./harness.js";

const WARNING = '1200 against a limit of 1000 (limits.file.max_lines) in "src/a.ts".';

describe("announceWarnings", () => {
  it("a warning is posted once per commit, and the round still runs", async () => {
    const harness = createHarness();
    const pr = harness.addOptedInPr();
    harness.governor = () => ({ action: "continue", warning: WARNING });
    const comments = () => harness.host.writes().filter((write) => /comment/iu.test(write.op));

    for (const kind of ["pr.opened", "pr.labeled"] as const) {
      const report = await harness.run(harness.jobFor(kind, pr.ref));
      const kinds = report.queued.map((job) => job.kind);
      assert.ok(kinds.includes("run.internal-review") || kind === "pr.labeled");
      for (const job of report.queued.filter((queued) => queued.kind === "run.notice")) {
        assert.equal(job.payload["notice"], "limit-warning");
        assert.equal(job.payload["detail"], WARNING);
        const { threadKey, dedupeKey, payload } = job;
        const notice = { kind: "run.notice", threadKey, dedupeKey, payload } as const;
        await harness.run(notice);
        await harness.run(notice);
      }
    }
    assert.equal(comments().length, 1);
  });

  it("adds nothing without a warning, on a stop, or when the handler throws", async () => {
    const harness = createHarness();
    const pr = harness.addOptedInPr();
    const report = await harness.run(harness.jobFor("pr.opened", pr.ref));
    assert.ok(report.queued.every((job) => job.kind !== "run.notice"));

    harness.governor = () => ({ action: "stop", reason: "limit-x", detail: "Too large." });
    const stopped = await harness.run(harness.jobFor("pr.synchronize", pr.ref));
    assert.ok(stopped.queued.every((job) => job.payload["notice"] !== "limit-warning"));

    const failing = announceWarnings(() => () => Promise.reject(new TransientError("later")));
    const job = harness.jobFor("pr.opened", pr.ref);
    await assert.rejects(async () => failing(harness.deps)({ job } as never), TransientError);
  });
});

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { dispositionCoverage } from "../../../src/pipeline/protocol/index.js";
import type { Disposition, Finding } from "../../../src/pipeline/types.js";

const sha = "c".repeat(40);
const findings: Finding[] = [
  { id: "F1", severity: "BLOCKER", title: "t", body: "b" },
  { id: "F2", severity: "MAJOR", title: "t", body: "b" },
  { id: "F3", severity: "MINOR", title: "t", body: "b" },
];
const fixed = (finding: string): Disposition => ({ finding, kind: "fixed", sha });

describe("dispositionCoverage", () => {
  it("is complete when every blocking finding is answered", () => {
    const coverage = dispositionCoverage(findings, { dispositions: [fixed("F1"), fixed("F2")] });
    assert.deepEqual(coverage.unanswered, []);
    assert.deepEqual(coverage.unknown, []);
    assert.equal(coverage.complete, true);
  });

  it("reports a silent blocking finding as unanswered, never as fixed", () => {
    const coverage = dispositionCoverage(findings, { dispositions: [fixed("F2"), fixed("F3")] });
    assert.deepEqual(coverage.unanswered, ["F1"]);
    assert.equal(coverage.complete, false);
  });

  it("reports dispositions for findings that were never handed over", () => {
    const coverage = dispositionCoverage(findings, {
      dispositions: [fixed("F1"), fixed("F2"), fixed("F9")],
    });
    assert.deepEqual(coverage.unknown, ["F9"]);
    assert.deepEqual(
      coverage.answered.map((item) => item.finding),
      ["F1", "F2"],
    );
    assert.equal(coverage.complete, false);
  });

  it("needs nothing when there are no blocking findings", () => {
    assert.equal(dispositionCoverage([], { dispositions: [] }).complete, true);
    assert.equal(dispositionCoverage(findings.slice(2), { dispositions: [] }).complete, true);
  });
});

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { formatResultBlock, parseReviewResult } from "../../../src/pipeline/protocol/index.js";
import type { Finding, ParsedResult, ReviewResult } from "../../../src/pipeline/types.js";
import {
  FULL_COVERAGE,
  decideVerdict as decide,
  isBlocking,
} from "../../../src/pipeline/verdict.js";

const head = "a".repeat(40);
const other = "b".repeat(40);
const finding = (id: string, severity: Finding["severity"]): Finding => ({
  id,
  severity,
  title: "t",
  body: "b",
});
const decideVerdict = (parsed: ParsedResult<ReviewResult>, expected: string) =>
  decide(parsed, expected, FULL_COVERAGE);
const ok = (value: ReviewResult): ParsedResult<ReviewResult> => ({ ok: true, value });
const result = (verdict: ReviewResult["verdict"], findings: Finding[]): ReviewResult => ({
  verdict,
  head,
  summary: "s",
  findings,
});

describe("decideVerdict", () => {
  it("passes only on an explicit pass with no blocking finding", () => {
    const decision = decideVerdict(ok(result("pass", [])), head);
    assert.equal(decision.verdict, "pass");
    assert.equal(decision.reason, "clean");
  });

  it("keeps minor findings on a pass without blocking it", () => {
    const decision = decideVerdict(ok(result("pass", [finding("F1", "MINOR")])), head);
    assert.equal(decision.verdict, "pass");
    assert.deepEqual(
      decision.minor.map((item) => item.id),
      ["F1"],
    );
    assert.deepEqual(decision.blocking, []);
  });

  for (const severity of ["BLOCKER", "MAJOR"] as const) {
    it(`turns a ${severity} finding into changes even when the reviewer wrote pass`, () => {
      const findings = [finding("F1", "MINOR"), finding("F2", severity)];
      for (const declared of ["pass", "changes"] as const) {
        const decision = decideVerdict(ok(result(declared, findings)), head);
        assert.equal(decision.verdict, "changes");
        assert.equal(decision.reason, "blocking-findings");
        assert.deepEqual(
          decision.blocking.map((item) => item.id),
          ["F2"],
        );
      }
    });
  }

  it("never reads a missing, repeated or invalid result as a pass", () => {
    const answers = [
      "",
      "LGTM, verdict: pass",
      `${formatResultBlock(result("pass", []))}\n${formatResultBlock(result("pass", []))}`,
      formatResultBlock({ verdict: "pass" }),
    ];
    for (const answer of answers) {
      const decision = decideVerdict(parseReviewResult(answer), head);
      assert.equal(decision.verdict, "unparseable");
      assert.equal(decision.reason, "no-result");
    }
  });

  it("rejects a result for any other commit", () => {
    const decision = decideVerdict(ok(result("pass", [])), other);
    assert.equal(decision.verdict, "unparseable");
    assert.equal(decision.reason, "wrong-head");
    const blocked = decideVerdict(ok(result("changes", [finding("F1", "BLOCKER")])), other);
    assert.equal(blocked.verdict, "unparseable");
    assert.deepEqual(blocked.blocking, []);
  });

  it("compares the head without regard to case or padding", () => {
    assert.equal(decideVerdict(ok(result("pass", [])), ` ${head.toUpperCase()} `).verdict, "pass");
  });

  it("does not pass a changes verdict that lists nothing blocking", () => {
    for (const findings of [[], [finding("F1", "MINOR")]]) {
      const decision = decideVerdict(ok(result("changes", findings)), head);
      assert.equal(decision.verdict, "unparseable");
      assert.equal(decision.reason, "changes-without-findings");
    }
  });

  it("writes details without model text", () => {
    const noisy = { ...finding("F1", "BLOCKER"), title: "zq-model-text", body: "zq-model-text" };
    const decision = decideVerdict(ok(result("changes", [noisy])), head);
    assert.ok(!decision.detail.includes("zq-model-text"));
  });
});

describe("decideVerdict with partial context", () => {
  const clean = ok(result("pass", [finding("F1", "MINOR")]));
  const omitted = ["src/widgets/a.ts", "src/widgets/b.ts"];

  it("does not pass on truncated context the reviewer did not read", () => {
    for (const filesRead of [null, [], ["src/widgets/a.ts"]]) {
      const decision = decide(clean, head, { supplied: "truncated", omitted, filesRead });
      assert.equal(decision.verdict, "unparseable");
      assert.equal(decision.reason, "truncated-context");
    }
  });

  it("passes on truncated context once every omitted file was read", () => {
    const filesRead = ["./src/widgets/a.ts", "src\\widgets\\b.ts", "README.md"];
    const decision = decide(clean, head, { supplied: "truncated", omitted, filesRead });
    assert.equal(decision.verdict, "pass");
  });

  it("does not pass when truncation is reported without saying what was cut", () => {
    const decision = decide(clean, head, { supplied: "truncated", omitted: [], filesRead: ["x"] });
    assert.equal(decision.verdict, "unparseable");
  });

  it("does not pass a review that was given nothing and read nothing", () => {
    for (const filesRead of [null, []]) {
      const decision = decide(clean, head, { supplied: "none", omitted: [], filesRead });
      assert.equal(decision.verdict, "unparseable");
      assert.equal(decision.reason, "no-reads");
    }
    assert.equal(
      decide(clean, head, { supplied: "none", omitted: [], filesRead: ["a.ts"] }).verdict,
      "pass",
    );
  });

  it("keeps blocking findings whatever the coverage", () => {
    const blocked = ok(result("changes", [finding("F1", "BLOCKER")]));
    const decision = decide(blocked, head, { supplied: "truncated", omitted, filesRead: null });
    assert.equal(decision.verdict, "changes");
  });
});

describe("isBlocking", () => {
  it("is true for BLOCKER and MAJOR only", () => {
    assert.equal(isBlocking("BLOCKER"), true);
    assert.equal(isBlocking("MAJOR"), true);
    assert.equal(isBlocking("MINOR"), false);
  });
});

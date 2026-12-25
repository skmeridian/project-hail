import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { measureChange } from "../../../src/pipeline/limits/measure.js";
import { evaluateSizeLimits } from "../../../src/pipeline/limits/size.js";
import { DEFAULT_SIZE_LIMITS } from "../../../src/pipeline/limits/sizeTypes.js";
import type {
  DiffStatFile,
  SizeFacts,
  SizeLimitsConfig,
} from "../../../src/pipeline/limits/sizeTypes.js";

const CONFIG: SizeLimitsConfig = {
  excludedPaths: ["*.lock"],
  pr: { maxChangedLines: { max: 100, action: "stop" }, maxFiles: { max: 3, action: "park" } },
  file: { maxLines: { max: 50, action: "stop" } },
  fix: {
    maxChangedLinesPerRound: { max: 20, action: "stop" },
    maxGrowth: { percent: 50, floorLines: 10, action: "park" },
  },
};

const file = (path: string, added: number, before?: number, after?: number): DiffStatFile => ({
  path,
  addedLines: added,
  deletedLines: 0,
  ...(before === undefined ? {} : { linesBefore: before }),
  ...(after === undefined ? {} : { linesAfter: after }),
});

const pr = (...files: DiffStatFile[]): SizeFacts => ({
  pr: measureChange(files, CONFIG.excludedPaths),
});

describe("evaluateSizeLimits", () => {
  it("passes a change within every limit, and a value equal to a limit", () => {
    assert.deepEqual(evaluateSizeLimits(pr(file("a.ts", 100, 0, 50)), CONFIG), {
      outcome: "ok",
      findings: [],
    });
  });

  it("reports changed lines and files over their limits with the configured action", () => {
    const result = evaluateSizeLimits(
      pr(file("a.ts", 40), file("b.ts", 40), file("c.ts", 20), file("d.ts", 1)),
      CONFIG,
    );
    assert.equal(result.outcome, "stop");
    assert.deepEqual(result.findings, [
      { limit: "pr.max_changed_lines", action: "stop", fixable: false, actual: 101, max: 100 },
      { limit: "pr.max_files", action: "park", fixable: false, actual: 4, max: 3 },
    ]);
  });

  it("does not let a lockfile regeneration trip the line or file limits", () => {
    const result = evaluateSizeLimits(
      pr(file("a.ts", 5), file("b.ts", 5), file("c.ts", 5), file("yarn.lock", 90_000)),
      CONFIG,
    );
    assert.equal(result.outcome, "ok");
  });

  const fileCases: readonly [name: string, before: number, after: number, expected: string][] = [
    ["a new file over the limit blocks", 0, 51, "stop"],
    ["a file taken over the limit blocks", 50, 51, "stop"],
    ["a file that grows while over blocks", 80, 81, "stop"],
    ["an oversized file that did not grow is advice", 80, 80, "warn-preexisting"],
    ["an oversized file that shrank is advice", 80, 70, "warn-preexisting"],
    ["a file brought back under the limit is fine", 80, 50, "ok"],
    ["a file under the limit is fine", 10, 20, "ok"],
  ];
  for (const [name, before, after, expected] of fileCases) {
    it(`file.max_lines: ${name}`, () => {
      const result = evaluateSizeLimits(pr(file("src/big.ts", 1, before, after)), CONFIG);
      const finding = result.findings[0];
      const got =
        finding === undefined
          ? "ok"
          : `${finding.action}${finding.preexisting === true ? "-preexisting" : ""}`;
      assert.equal(got, expected);
      if (finding !== undefined) {
        assert.equal(finding.path, "src/big.ts");
        assert.equal(result.outcome, finding.action);
      }
    });
  }

  it("file.max_lines judges only touched, counted files with known lengths", () => {
    const result = evaluateSizeLimits(pr(file("a.ts", 1), file("big.lock", 1, 0, 900)), CONFIG);
    assert.equal(result.outcome, "ok");
  });

  it("limits what one fixer round may change", () => {
    const facts: SizeFacts = {
      ...pr(file("a.ts", 30)),
      fixRound: measureChange([file("a.ts", 21), file("x.lock", 500)], CONFIG.excludedPaths),
    };
    assert.deepEqual(evaluateSizeLimits(facts, CONFIG).findings, [
      {
        limit: "fix.max_changed_lines_per_round",
        action: "stop",
        fixable: false,
        actual: 21,
        max: 20,
      },
    ]);
  });

  const growthCases: readonly [atOptIn: number, byFixes: number, max: number | null][] = [
    [40, 20, null],
    [40, 21, 20],
    [4, 10, null],
    [4, 11, 10],
    [0, 11, 10],
  ];
  for (const [atOptIn, byFixes, max] of growthCases) {
    it(`fix.max_growth: ${byFixes} fix lines on ${atOptIn} at opt-in`, () => {
      const facts: SizeFacts = {
        ...pr(file("a.ts", 30)),
        fixes: { changedLinesAtOptIn: atOptIn, changedLinesByFixes: byFixes },
      };
      const result = evaluateSizeLimits(facts, CONFIG);
      assert.deepEqual(
        result.findings,
        max === null
          ? []
          : [{ limit: "fix.max_growth", action: "park", fixable: false, actual: byFixes, max }],
      );
    });
  }

  it("never classifies a size finding as fixable", () => {
    const facts: SizeFacts = {
      pr: measureChange(
        [file("a.ts", 500, 0, 500), file("b.ts", 1), file("c.ts", 1), file("d.ts", 1)],
        [],
      ),
      fixRound: measureChange([file("a.ts", 500)], []),
      fixes: { changedLinesAtOptIn: 1, changedLinesByFixes: 500 },
    };
    const result = evaluateSizeLimits(facts, CONFIG);
    assert.equal(result.findings.length, 5);
    assert.ok(result.findings.every((finding) => finding.fixable === false));
  });

  it("warn is the outcome only when nothing stops or parks", () => {
    const warn: SizeLimitsConfig = {
      ...CONFIG,
      pr: { ...CONFIG.pr, maxChangedLines: { max: 100, action: "warn" } },
    };
    assert.equal(evaluateSizeLimits(pr(file("a.ts", 101)), warn).outcome, "warn");
  });

  it("clamps a limit above its hard ceiling", () => {
    const loose: SizeLimitsConfig = {
      ...CONFIG,
      pr: { ...CONFIG.pr, maxChangedLines: { max: Number.POSITIVE_INFINITY, action: "stop" } },
    };
    const result = evaluateSizeLimits(pr(file("a.ts", 1_000_000)), loose);
    assert.equal(result.outcome, "stop");
    assert.equal(evaluateSizeLimits(pr(file("a.ts", 1500)), DEFAULT_SIZE_LIMITS).outcome, "ok");
  });
});

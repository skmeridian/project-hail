import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { ReviewModeInputs } from "../../src/pipeline/contextBudget.js";
import {
  chooseReviewMode,
  estimateTokens,
  passAllowedWithContext,
  trimCheckOutput,
  trimDiff,
  trimText,
} from "../../src/pipeline/contextBudget.js";

const lines = (n: number, prefix = "line"): string =>
  Array.from({ length: n }, (_, i) => `${prefix} ${String(i + 1)} some filler text`).join("\n");

describe("trimText", () => {
  it("returns a text that fits unchanged", () => {
    const text = lines(3);
    assert.deepEqual(trimText(text, 1000), {
      text,
      truncated: false,
      tokens: estimateTokens(text),
      omittedLines: 0,
    });
  });

  for (const keep of ["head", "tail", "both"] as const) {
    it(`keeps the ${keep}, stays within budget and says what was cut`, () => {
      const out = trimText(lines(400), 300, keep);
      assert.equal(out.truncated, true);
      assert.ok(out.tokens <= 300, `tokens ${String(out.tokens)}`);
      assert.ok(out.omittedLines > 0);
      assert.match(
        out.text,
        new RegExp(`\\[\\.\\.\\. ${String(out.omittedLines)} lines omitted by Hail`, "u"),
      );
      const kept = out.text.split("\n").length - 1;
      assert.equal(kept + out.omittedLines, 400);
      assert.equal(out.text.startsWith("line 1 "), keep !== "tail");
      assert.equal(out.text.endsWith("line 400 some filler text"), keep !== "head");
    });
  }

  it("accepts CRLF input", () => {
    const out = trimText(lines(400).replaceAll("\n", "\r\n"), 300, "head");
    assert.equal(out.truncated, true);
    assert.ok(!out.text.includes("\r"));
  });

  it("still leaves the note when the budget is tiny", () => {
    const out = trimText(lines(50), 1);
    assert.match(out.text, /^\[\.\.\. 50 lines omitted/u);
  });
});

describe("trimCheckOutput", () => {
  it("returns short output unchanged", () => {
    assert.equal(trimCheckOutput("ok\nError: boom", 100).truncated, false);
  });

  it("keeps the failing part and the tail, and notes both cuts", () => {
    const output = [
      lines(300, "setup"),
      "src/a.test.ts: Error: expected 1 to equal 2",
      lines(300, "after"),
      "2 failed, 40 passed",
    ].join("\n");
    const out = trimCheckOutput(output, 400);
    assert.ok(out.tokens <= 400, `tokens ${String(out.tokens)}`);
    assert.match(out.text, /^\[\.\.\. 295 leading lines omitted/u);
    assert.match(out.text, /setup 296 /u); // five lines of context before the failure
    assert.match(out.text, /Error: expected 1 to equal 2/u);
    assert.ok(out.text.endsWith("2 failed, 40 passed"));
    assert.ok(!out.text.includes("setup 1 "));
    assert.equal(out.text.split("\n").length - 2 + out.omittedLines, 602);
  });

  it("keeps the tail when nothing looks like a failure", () => {
    const out = trimCheckOutput(lines(500), 200);
    assert.ok(out.text.endsWith("line 500 some filler text"));
    assert.ok(!out.text.includes("line 1 some"));
  });

  it("finds a failure on the first line and in CRLF output", () => {
    const out = trimCheckOutput(`FAILED to start\r\n${lines(500).replaceAll("\n", "\r\n")}`, 200);
    assert.ok(out.text.startsWith("FAILED to start\n"));
    assert.ok(out.tokens <= 200);
  });
});

describe("trimDiff", () => {
  const small = { path: "src/small.ts", patch: lines(5) };
  const medium = { path: "src/medium.ts", patch: lines(60) };
  const huge = { path: "src/huge.ts", patch: lines(3000) };

  it("keeps everything when it fits", () => {
    const out = trimDiff([huge, small], 100_000);
    assert.deepEqual(out.files, [huge, small]);
    assert.equal(out.note, null);
    assert.deepEqual([out.omittedPaths, out.truncatedPaths], [[], []]);
  });

  it("keeps small files whole, cuts the big one, keeps the order and stays in budget", () => {
    const out = trimDiff([huge, small, medium], 1500);
    assert.deepEqual(
      out.files.map((f) => f.path),
      ["src/huge.ts", "src/small.ts", "src/medium.ts"],
    );
    assert.equal(out.files[1], small);
    assert.equal(out.files[2], medium);
    assert.deepEqual(out.truncatedPaths, ["src/huge.ts"]);
    assert.ok(out.tokens <= 1500, `tokens ${String(out.tokens)}`);
    assert.equal(
      out.tokens,
      out.files.reduce((sum, f) => sum + estimateTokens(f.patch), 0),
    );
    assert.match(out.files[0]?.patch ?? "", /lines omitted by Hail/u);
    assert.match(out.note ?? "", /patches cut short: src\/huge\.ts/u);
  });

  it("names files that are left out entirely", () => {
    const out = trimDiff([huge, medium, small], estimateTokens(small.patch) + 10);
    assert.deepEqual(out.files, [small]);
    assert.deepEqual(out.omittedPaths, ["src/huge.ts", "src/medium.ts"]);
    assert.match(out.note ?? "", /files left out entirely: src\/huge\.ts, src\/medium\.ts/u);
  });

  it("caps a single file at the per-file limit", () => {
    const out = trimDiff([huge], 10_000, 500);
    assert.ok(out.tokens <= 500);
    assert.deepEqual(out.truncatedPaths, ["src/huge.ts"]);
  });
});

describe("chooseReviewMode", () => {
  const base: ReviewModeInputs = {
    purpose: "round",
    lastReviewedHead: "aaa111",
    lastReviewedIsAncestor: true,
    baseMergeOverlaps: false,
    deltaTokens: 500,
    fullTokens: 9000,
    incrementalStreak: 1,
    maxIncrementalStreak: 4,
  };
  const full = (reason: string) => ({ mode: "full", reason });
  const incremental = {
    mode: "incremental",
    since: "aaa111",
    context: ["fix-delta", "prior-findings", "full-diff"],
  };
  const cases: [string, Partial<ReviewModeInputs>, object][] = [
    ["a small fix since the last review", {}, incremental],
    ["the final review before a merge", { purpose: "gate" }, full("final-review")],
    ["the first review", { lastReviewedHead: null }, full("first-review")],
    ["rewritten history", { lastReviewedIsAncestor: false }, full("history-not-linear")],
    ["unknown ancestry", { lastReviewedIsAncestor: undefined }, full("history-not-linear")],
    [
      "a base merge touching the same files",
      { baseMergeOverlaps: true },
      full("base-merge-overlaps"),
    ],
    ["an unknown base merge", { baseMergeOverlaps: undefined }, full("base-merge-overlaps")],
    ["no fix delta", { deltaTokens: undefined }, full("no-fix-delta")],
    ["a delta as large as the full diff", { deltaTokens: 9000 }, full("delta-not-smaller")],
    [
      "too many incremental reviews in a row",
      { incrementalStreak: 4 },
      full("periodic-full-review"),
    ],
    [
      "a streak limit of zero still forces periodic full reviews",
      { maxIncrementalStreak: 0 },
      full("periodic-full-review"),
    ],
    ["the last incremental review before the periodic one", { incrementalStreak: 3 }, incremental],
  ];
  for (const [name, over, expected] of cases) {
    it(name, () => {
      assert.deepEqual(chooseReviewMode({ ...base, ...over }), expected);
    });
  }
});

describe("passAllowedWithContext", () => {
  it("allows a pass only when every omitted or cut file was read", () => {
    assert.deepEqual(passAllowedWithContext([], []), { allowed: true });
    assert.deepEqual(passAllowedWithContext(["src/a.ts"], ["src/b.ts", "src\\a.ts"]), {
      allowed: true,
    });
    assert.deepEqual(passAllowedWithContext(["src/a.ts", "src/b.ts"], ["src/b.ts"]), {
      allowed: false,
      unread: ["src/a.ts"],
    });
  });
});

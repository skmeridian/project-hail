import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { DEFAULT_NO_PROGRESS, detectNoProgress } from "../../../src/pipeline/limits/progress.js";
import type { ReviewRound } from "../../../src/pipeline/limits/progress.js";
import type { FindingFingerprint, FindingSource } from "../../../src/pipeline/types.js";

const f = (
  name: string,
  line?: number,
  source: FindingSource = "internal",
): FindingFingerprint => ({
  source,
  path: "src/a.ts",
  line: line ?? null,
  titleHash: `hash-${name}`,
});

/** A round at head `h<n>`; `claimed` lists finding names the fixer then claimed fixed. */
function round(
  n: number,
  findings: readonly FindingFingerprint[],
  attempted: readonly string[] = [],
  extra: Partial<ReviewRound> = {},
): ReviewRound {
  return {
    headSha: `h${n}`,
    source: "internal",
    findings,
    attempted: attempted.map((name) => f(name)),
    untestable: [],
    ...extra,
  };
}

const detect = (history: readonly ReviewRound[]) => detectNoProgress(history, DEFAULT_NO_PROGRESS);

describe("detectNoProgress", () => {
  it("reports progress for an empty history, a first review and a shrinking list", () => {
    assert.deepEqual(detect([]), { kind: "progress" });
    assert.deepEqual(detect([round(1, [f("a"), f("b")])]), { kind: "progress" });
    const shrinking = [
      round(1, [f("a"), f("b"), f("c")], ["a"]),
      round(2, [f("b"), f("c")], ["b"]),
      round(3, [f("c")], ["c"]),
      round(4, []),
    ];
    assert.deepEqual(detect(shrinking), { kind: "progress" });
  });

  it("stops when a finding comes back after three fix rounds", () => {
    const history = [
      { ...round(1, [f("a", 10), f("b")]), attempted: [f("a", 10), f("b")] },
      { ...round(2, [f("a", 12)]), attempted: [f("a", 12)] },
      { ...round(3, [f("a", 13)]), attempted: [f("a", 13)] },
      round(4, [f("a", 14)]),
    ];
    assert.deepEqual(detect(history.slice(0, 3)), { kind: "progress" });
    assert.deepEqual(detect(history), {
      kind: "no-progress",
      reason: "repeated-finding",
      source: "internal",
      finding: f("a", 14),
      times: 3,
    });
  });

  it("does not count a recurrence no fix round was run for, or a re-review of one head", () => {
    assert.deepEqual(detect([round(1, [f("a")]), round(2, [f("a")]), round(3, [])]), {
      kind: "progress",
    });
    const sameHead = [round(1, [f("a")], ["a"]), round(1, [f("a")], ["a"]), round(1, [f("a")])];
    assert.deepEqual(detect(sameHead), { kind: "progress" });
  });

  it("has a reason of its own when claimed fixes could not be tested for want of checks", () => {
    const untested = (n: number) => round(n, [f("a")], [], { untestable: [f("a")] });
    const end = round(4, [f("a")]);
    const reasonOf = (history: readonly ReviewRound[]) => {
      const found = detect(history);
      return found.kind === "progress" ? found.kind : found.reason;
    };
    assert.equal(reasonOf([untested(1), untested(2), untested(3)]), "progress");
    assert.equal(reasonOf([untested(1), untested(2), untested(3), end]), "claims-untestable");
    assert.equal(
      reasonOf([round(1, [f("a")], ["a"]), untested(2), round(3, [f("a")], ["a"]), end]),
      "claims-untestable",
    );
  });

  it("stops when the finding count has not gone down over the configured rounds", () => {
    const history = [
      round(1, [f("a"), f("b")]),
      round(2, [f("c"), f("d")]),
      round(3, [f("e"), f("g")]),
      round(4, [f("h"), f("i"), f("j")]),
    ];
    assert.deepEqual(detect(history.slice(0, 3)), { kind: "progress" });
    assert.deepEqual(detect(history), {
      kind: "no-progress",
      reason: "findings-not-decreasing",
      source: "internal",
      counts: [2, 2, 2, 3],
    });
    const dipped = [...history.slice(0, 2), round(3, [f("e")]), round(4, [f("h"), f("i")])];
    assert.deepEqual(detect(dipped), { kind: "progress" });
  });

  it("stops when a finding that went away comes back", () => {
    const history = [round(1, [f("a")], ["a"]), round(2, [f("b")], ["b"]), round(3, [f("a")])];
    assert.deepEqual(detect(history), {
      kind: "no-progress",
      reason: "oscillation",
      cause: "finding-returned",
      source: "internal",
      finding: f("a"),
    });
  });

  it("stops when the head tree equals an earlier head's tree", () => {
    const tree = (n: number, id: string) => round(n, [f(`x${n}`)], [], { headTree: id });
    assert.deepEqual(detect([tree(1, "t1"), tree(2, "t2"), tree(3, "t1")]), {
      kind: "no-progress",
      reason: "oscillation",
      cause: "tree-repeated",
      headSha: "h3",
      earlierHeadSha: "h1",
    });
    assert.deepEqual(detect([tree(1, "t1"), tree(2, "t1")]), { kind: "progress" });
    assert.deepEqual(detect([tree(1, "t1"), tree(2, "t2"), tree(3, "t3")]), { kind: "progress" });
  });

  it("stops when a reviewer raises a different finding on the same lines round after round", () => {
    const history = [
      round(1, [f("a", 40), f("z", 400)], ["a"]),
      round(2, [f("b", 42)], ["b"]),
      round(3, [f("c", 44)]),
    ];
    assert.deepEqual(detect(history), {
      kind: "no-progress",
      reason: "reviewer-flip-flop",
      source: "internal",
      path: "src/a.ts",
      rounds: 3,
    });
    const elsewhere = [history[0], history[1], round(3, [f("c", 300)])].filter(
      (entry) => entry !== undefined,
    );
    assert.deepEqual(detect(elsewhere), { kind: "progress" });
    const noLines = [round(1, [f("a")]), round(2, [f("b")]), round(3, [f("c")])];
    assert.equal(
      detectNoProgress(noLines, { ...DEFAULT_NO_PROGRESS, stalledRounds: 9 }).kind,
      "progress",
    );
  });

  it("judges each source on its own history", () => {
    const ext = (n: number, name: string) =>
      round(n, [f(name, undefined, "external")], [], { source: "second-opinion" });
    const history = [
      round(1, [f("a")], ["a"]),
      ext(1, "p"),
      round(2, [f("b")], ["b"]),
      ext(2, "q"),
      round(3, []),
    ];
    assert.deepEqual(detect(history), { kind: "progress" });
  });

  it("ignores a repeated finding that is no longer open", () => {
    const history = [
      round(1, [f("a")], ["a"]),
      round(2, [f("a")], ["a"]),
      round(3, [f("a")], ["a"]),
      round(4, []),
    ];
    assert.deepEqual(detect(history), { kind: "progress" });
  });
});

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { measureChange } from "../../../src/pipeline/limits/measure.js";
import { matchesPath } from "../../../src/pipeline/limits/pathGlob.js";
import { DEFAULT_EXCLUDED_PATHS } from "../../../src/pipeline/limits/sizeTypes.js";
import type { DiffStatFile } from "../../../src/pipeline/limits/sizeTypes.js";
import { clampToBound, LIMIT_BOUNDS } from "../../../src/util/limitBounds.js";

const file = (path: string, added: number | null, deleted: number | null = 0): DiffStatFile => ({
  path,
  addedLines: added,
  deletedLines: deleted,
});

describe("matchesPath", () => {
  const cases: readonly [pattern: string, path: string, expected: boolean][] = [
    ["*.lock", "yarn.lock", true],
    ["*.lock", "pkg/core/Cargo.lock", true],
    ["*.lock", "pkg/core/lock.ts", false],
    ["*-lock.yaml", "pnpm-lock.yaml", true],
    ["vendor/**", "vendor/lib/a.go", true],
    ["vendor/**", "src/vendor/a.go", false],
    ["**/vendor/**", "src/vendor/a.go", true],
    ["src/*.ts", "src/a.ts", true],
    ["src/*.ts", "src/deep/a.ts", false],
    ["src/**/*.ts", "src/a.ts", true],
    ["src/**/*.ts", "src/deep/er/a.ts", true],
    ["docs/?.md", "docs/a.md", true],
    ["docs/?.md", "docs/ab.md", false],
    ["*.LOCK", "Yarn.lock", true],
    ["vendor/**", "vendor\\lib\\a.go", true],
    ["a.b", "axb", false],
    ["(x)+", "(x)+", true],
    ["", "a", false],
  ];
  for (const [pattern, path, expected] of cases) {
    it(`${JSON.stringify(pattern)} ${expected ? "matches" : "does not match"} ${path}`, () => {
      assert.equal(matchesPath(pattern, path), expected);
    });
  }
});

describe("measureChange", () => {
  it("counts added plus removed lines and files, and names the largest file", () => {
    const measure = measureChange([file("src/b.ts", 10, 5), file("src/a.ts", 40, 2)], []);
    assert.equal(measure.changedLines, 57);
    assert.equal(measure.files, 2);
    assert.deepEqual(measure.largestFile, { path: "src/a.ts", changedLines: 42 });
    assert.deepEqual(
      measure.counted.map((entry) => entry.path),
      ["src/a.ts", "src/b.ts"],
    );
  });

  it("leaves a regenerated lockfile out of every counted figure and reports it", () => {
    const measure = measureChange(
      [file("src/a.ts", 3, 1), file("pnpm-lock.yaml", 9000, 8000), file("vendor/x/y.go", 500)],
      DEFAULT_EXCLUDED_PATHS,
    );
    assert.equal(measure.changedLines, 4);
    assert.equal(measure.files, 1);
    assert.equal(measure.excludedLines, 17500);
    assert.equal(measure.excludedFiles, 2);
    assert.deepEqual(measure.largestFile, { path: "src/a.ts", changedLines: 4 });
  });

  it("counts a binary file as a file with no lines", () => {
    const measure = measureChange([file("logo.png", null, null)], []);
    assert.equal(measure.files, 1);
    assert.equal(measure.changedLines, 0);
  });

  it("does not depend on input order and breaks ties by path", () => {
    const files = [file("b.ts", 5), file("a.ts", 5), file("c.ts", 1)];
    const forward = measureChange(files, []);
    assert.deepEqual(measureChange([...files].reverse(), []), forward);
    assert.equal(forward.largestFile?.path, "a.ts");
  });

  it("is empty for an empty diff and ignores nonsense counts", () => {
    assert.deepEqual(measureChange([], []), {
      changedLines: 0,
      files: 0,
      excludedLines: 0,
      excludedFiles: 0,
      largestFile: null,
      counted: [],
    });
    const odd = measureChange([file("a.ts", Number.NaN, -4)], []);
    assert.equal(odd.changedLines, 0);
  });

  it("carries file lengths, and null when they are unknown", () => {
    const measure = measureChange(
      [{ ...file("a.ts", 1), linesBefore: 10, linesAfter: 11 }, file("b.ts", 1)],
      [],
    );
    assert.deepEqual(
      measure.counted.map((entry) => [entry.linesBefore, entry.linesAfter]),
      [
        [10, 11],
        [null, null],
      ],
    );
  });
});

describe("limit bounds", () => {
  it("every bound has a default between 1 and a finite ceiling", () => {
    for (const [key, bound] of Object.entries(LIMIT_BOUNDS)) {
      assert.ok(Number.isFinite(bound.ceiling), key);
      assert.ok(bound.default >= 1 && bound.default <= bound.ceiling, key);
    }
  });

  it("clamps to the ceiling and to 1, and never yields an unbounded value", () => {
    assert.equal(clampToBound("pr.max_files", 5), 5);
    assert.equal(clampToBound("pr.max_files", 10 ** 9), LIMIT_BOUNDS["pr.max_files"].ceiling);
    assert.equal(clampToBound("pr.max_files", 0), 1);
    assert.equal(clampToBound("pr.max_files", -3), 1);
    assert.equal(
      clampToBound("pr.max_files", Number.POSITIVE_INFINITY),
      LIMIT_BOUNDS["pr.max_files"].default,
    );
    assert.equal(clampToBound("pr.max_files", Number.NaN), LIMIT_BOUNDS["pr.max_files"].default);
  });
});

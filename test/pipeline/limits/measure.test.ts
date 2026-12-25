import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { measureChange } from "../../../src/pipeline/limits/measure.js";
import { matchesPath } from "../../../src/pipeline/limits/pathGlob.js";
import { DEFAULT_LOCKFILES } from "../../../src/pipeline/limits/sizeTypes.js";
import type {
  DiffStatFile,
  SizeExclusions,
  SizeTreeFacts,
} from "../../../src/pipeline/limits/sizeTypes.js";
import { clampToBound, LIMIT_BOUNDS } from "../../../src/util/limitBounds.js";

const file = (path: string, added: number | null, deleted: number | null = 0): DiffStatFile => ({
  path,
  addedLines: added,
  deletedLines: deleted,
});

/** Manifests that exist on both sides of the change. */
const bothTrees = (manifests: readonly string[]): SizeTreeFacts => ({
  baseGeneratedPaths: [],
  manifestPaths: manifests,
  baseManifestPaths: manifests,
});
const TREE: SizeTreeFacts = { baseGeneratedPaths: [], manifestPaths: [], baseManifestPaths: [] };
const NONE: SizeExclusions = { lockfiles: [], excludedPaths: [] };
const DEFAULTS: SizeExclusions = { lockfiles: DEFAULT_LOCKFILES, excludedPaths: [] };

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
    const measure = measureChange([file("src/b.ts", 10, 5), file("src/a.ts", 40, 2)], NONE, TREE);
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
      [file("src/a.ts", 3, 1), file("pnpm-lock.yaml", 9000, 8000), file("svc/api/go.sum", 500)],
      DEFAULTS,
      bothTrees(["package.json", "svc/api/go.mod"]),
    );
    assert.equal(measure.changedLines, 4);
    assert.equal(measure.files, 1);
    assert.equal(measure.excludedLines, 17500);
    assert.equal(measure.excludedFiles, 2);
    assert.deepEqual(measure.largestFile, { path: "src/a.ts", changedLines: 4 });
  });

  it("counts a lockfile whose manifest only the pull request adds, or removes", () => {
    const files = [file("tools/yarn.lock", 900, 0), file("tools/package.json", 5, 0)];
    const exclusions = { lockfiles: DEFAULT_LOCKFILES, excludedPaths: [] };
    const manifest = ["tools/package.json"];
    const lines = (head: string[], base: string[]): number =>
      measureChange(files, exclusions, {
        baseGeneratedPaths: [],
        manifestPaths: head,
        baseManifestPaths: base,
      }).changedLines;
    assert.equal(lines(manifest, []), 905);
    assert.equal(lines([], manifest), 905);
    assert.equal(lines(manifest, manifest), 5);
  });

  it("counts a lockfile name that has no manifest beside it", () => {
    const tree = bothTrees(["package.json", "svc/go.mod"]);
    const files = [
      file("hidden/yarn.lock", 4000),
      file("svc/api/go.sum", 3000),
      file("svc/yarn.lock", 2000),
      file("yarn.lock", 100),
      file("svc/go.sum", 50),
    ];
    const measure = measureChange(files, DEFAULTS, tree);
    assert.equal(measure.changedLines, 9000);
    assert.equal(measure.excludedLines, 150);
    assert.deepEqual(
      measure.counted.map((entry) => entry.path),
      ["hidden/yarn.lock", "svc/api/go.sum", "svc/yarn.lock"],
    );
  });

  it("by default an author cannot hide size behind a file name or a directory", () => {
    const hidden = [
      file("vendor/engine/core.go", 4000),
      file("src/logic.generated.ts", 3000),
      file("third_party/x.js", 2000),
      file("app.min.js", 1000),
      file("src/not-a-yarn.lock", 500),
      file("src/yarn.lock.ts", 400),
      file("YARN.LOCK", 300),
    ];
    const measure = measureChange(hidden, DEFAULTS, {
      baseGeneratedPaths: [],
      manifestPaths: ["package.json", "src/package.json"],
      baseManifestPaths: ["package.json", "src/package.json"],
    });
    assert.equal(measure.changedLines, 11200);
    assert.equal(measure.files, 7);
    assert.equal(measure.excludedFiles, 0);
  });

  it("excludes what the operator's configuration lists and what the base branch marks generated", () => {
    const files = [
      file("vendor/engine/core.go", 4000),
      file("src/schema.gen.ts", 3000),
      file("src/other.gen.ts", 20),
      file("src/a.ts", 5),
    ];
    const operator = measureChange(files, { lockfiles: [], excludedPaths: ["vendor/**"] }, TREE);
    assert.equal(operator.changedLines, 3025);
    const base = measureChange(files, NONE, {
      baseGeneratedPaths: ["./src/schema.gen.ts"],
      manifestPaths: [],
      baseManifestPaths: [],
    });
    assert.equal(base.changedLines, 4025);
    assert.equal(base.excludedLines, 3000);
    assert.deepEqual(
      base.counted.map((entry) => entry.path),
      ["src/a.ts", "src/other.gen.ts", "vendor/engine/core.go"],
    );
  });

  it("counts a binary file as a file with no lines", () => {
    const measure = measureChange([file("logo.png", null, null)], NONE, TREE);
    assert.equal(measure.files, 1);
    assert.equal(measure.changedLines, 0);
  });

  it("does not depend on input order and breaks ties by path", () => {
    const files = [file("b.ts", 5), file("a.ts", 5), file("c.ts", 1)];
    const forward = measureChange(files, NONE, TREE);
    assert.deepEqual(measureChange([...files].reverse(), NONE, TREE), forward);
    assert.equal(forward.largestFile?.path, "a.ts");
  });

  it("is empty for an empty diff and ignores nonsense counts", () => {
    assert.deepEqual(measureChange([], NONE, TREE), {
      changedLines: 0,
      files: 0,
      excludedLines: 0,
      excludedFiles: 0,
      largestFile: null,
      counted: [],
    });
    const odd = measureChange([file("a.ts", Number.NaN, -4)], NONE, TREE);
    assert.equal(odd.changedLines, 0);
  });

  it("carries file lengths, and null when they are unknown", () => {
    const measure = measureChange(
      [{ ...file("a.ts", 1), linesBefore: 10, linesAfter: 11 }, file("b.ts", 1)],
      NONE,
      TREE,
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

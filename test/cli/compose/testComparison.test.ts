import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  areProved,
  failedTwice,
  judgeTests,
  named,
  tally,
  withoutCopy,
} from "../../../src/cli/compose/testComparison.js";
import type { ReportedTest } from "../../../src/cli/compose/testReport.js";

/** `a b!` is a passing `a` and a failing `b`; `c?` was skipped. All are in one file. */
const tests = (text: string): ReportedTest[] =>
  text
    .split(" ")
    .filter((word) => word !== "")
    .map((word) => ({
      ...{ path: ["suite", word.replace(/[!?]$/u, "")], places: ["test/a.test.ts"] },
      outcome: word.endsWith("!") ? "failed" : word.endsWith("?") ? "skipped" : "passed",
    }));
const run = (text: string) => tally(tests(text));
const label = (name: string): string => `test/a.test.ts > suite > ${name}`;

describe("the tests of a command that failed twice with the fix", () => {
  const twice = (first: string, again: string) => {
    const found = failedTwice(run(first), run(again));
    return found && [[...found.failing.values()].map((one) => one.label), found.unstable];
  };

  it("are those that failed both times; one that passed once is unstable", () => {
    assert.deepEqual(twice("a b! c!", "a b! c"), [[label("b")], [label("c")]]);
    assert.deepEqual(twice("a! b", "a b!"), [[], [label("a"), label("b")]]);
  });

  it("include one that failed and did not run the other time", () => {
    assert.deepEqual(twice("a! b!", "b!"), [[label("a"), label("b")], []]);
    assert.deepEqual(twice("a! b!", "a? b!"), [[label("a"), label("b")], []]);
  });

  it("are not known when a report is missing or names no failed test", () => {
    for (const [first, again] of [
      ["", "a!"],
      ["a!", ""],
      ["a!", "a"],
      ["a", "a"],
    ] as const) {
      assert.equal(twice(first, again), null, `${first} / ${again}`);
    }
  });
});

describe("a command that fails without the fix too", () => {
  const judge = (withFix: string, without: string, first = withFix) =>
    judgeTests(run(first), run(withFix), run(without));

  it("is old when every failing test fails there as well", () => {
    assert.deepEqual(judge("a b!", "a b!"), { kind: "old", old: [label("b")] });
    // The fix adds a test and repairs another.
    assert.deepEqual(judge("a b! c new", "a b! c!"), { kind: "old", old: [label("b")] });
    // One that is only unstable is not held against the fix.
    assert.deepEqual(judge("a b!", "a b!", "a! b!"), { kind: "old", old: [label("b")] });
  });

  it("is the fix's fault for one new failure, however many old ones hide it", () => {
    const fault = { kind: "the-fix", old: [label("b"), label("c")] };
    assert.deepEqual(judge("a! b! c!", "a b! c!"), fault);
    assert.deepEqual(judge("b! c! new!", "b! c!"), fault);
    // Two tests of one name: one of them failed before, and now both do.
    assert.deepEqual(judge("a! a!", "a! a"), { kind: "the-fix", old: [] });
  });

  it("is the fix's fault when no test loads with it and some do without", () => {
    assert.deepEqual(judge("", "a b!"), { kind: "the-fix", old: [] });
    assert.deepEqual(judge("", ""), { kind: "no-tests" });
  });

  it("is not compared when a test that passes there did not run with the fix", () => {
    assert.deepEqual(judge("b!", "a b!"), { kind: "missing" });
    assert.deepEqual(judge("a? b!", "a b!"), { kind: "missing" });
    assert.deepEqual(judge("a b!", "a a b!"), { kind: "missing" });
  });

  it("is not compared when a report does not explain the failure", () => {
    for (const [withFix, without] of [
      ["a b", "a b!"],
      ["b!", ""],
      ["b!", "a"],
    ] as const) {
      assert.deepEqual(judge(withFix, without), { kind: "no-tests" }, `${withFix} / ${without}`);
    }
    // Known all the same: this one passes without the fix.
    assert.deepEqual(judge("b!", "b"), { kind: "the-fix", old: [] });
  });
});

it("a test has one name in every copy, however the runner writes its path", () => {
  const at = (file: string): ReportedTest[] => [
    { path: [`loads ${file}`], places: [file], outcome: "failed" },
  ];
  const wanted = at("test/a.test.ts");
  for (const root of ["/srv/hail work/jobs", "C:\\hail\\jobs", "file:///srv/jobs"]) {
    const separator = root.includes("\\") ? "\\" : "/";
    for (const copy of ["c-1", "c-2"]) {
      const file = [root, copy, "repo", "test", "a.test.ts"].join(separator);
      const [found] = withoutCopy(at(file), copy);
      assert.ok(found !== undefined);
      if (!root.includes(" ")) assert.deepEqual([found], wanted, file);
      assert.ok(!found.places.join("").includes(copy));
    }
  }
  const windows = "a\\b stays as it is";
  assert.equal(
    withoutCopy([{ path: [windows], places: [], outcome: "passed" }], "c-1")[0]?.path[0],
    windows,
  );
});

it("a list of tests keeps the first names, cut, and counts them all", () => {
  const long = [...tally([{ path: ["x".repeat(5_000)], places: [], outcome: "failed" }]).values()];
  assert.equal(long[0]?.label.length, 200);
  const { names, count } = named(Array.from({ length: 30 }, (_, index) => String(index)));
  assert.deepEqual([names.length, names[0], count], [20, "0", 30]);
});

describe("the test that proves a fix", () => {
  const FILE = "pkg/test/a.test.ts";
  const one = (outcome: ReportedTest["outcome"], ...places: string[]): ReportedTest => ({
    ...{ path: ["suite", "counts"], places, outcome },
  });
  const proved = (...reports: ReportedTest[][]) =>
    areProved([{ test: FILE, testName: "suite > counts" }], reports);

  it("has to run and to pass in a report", () => {
    assert.equal(proved([one("passed", FILE)]), true);
    assert.equal(proved([], [one("passed", FILE)]), true);
    assert.equal(proved(), false);
    assert.equal(proved([one("skipped", FILE)]), false);
    assert.equal(proved([one("passed", FILE)], [one("failed", FILE)]), false);
  });

  it("is looked for in its file, where the report names files", () => {
    for (const place of ["test/a.test.ts", `/srv/x/${FILE}`, "pkg\\test\\a.test.ts", "./" + FILE]) {
      assert.equal(proved([one("passed", place)]), true, place);
    }
    assert.equal(proved([one("passed", "pkg/test/b.test.ts")]), false);
    assert.equal(proved([one("passed", "pkg.test.a"), one("passed", "b.test.ts")]), true);
    const inSuite: ReportedTest = { path: ["b.test.ts", "counts"], places: [], outcome: "passed" };
    assert.equal(areProved([{ test: FILE, testName: "counts" }], [[inSuite]]), false);
  });

  it("is needed for every claimed fix", () => {
    const reports = [[one("passed", FILE)]];
    const good = { test: FILE, testName: "counts" };
    assert.equal(areProved([good, good], reports), true);
    for (const bad of [{}, { test: FILE }, { test: FILE, testName: "other" }]) {
      assert.equal(areProved([good, bad], reports), false);
    }
    assert.equal(areProved([], reports), false);
  });
});

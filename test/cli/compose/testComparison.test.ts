import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  areProved,
  failedTwice,
  judgeTests,
  named,
  withoutCopy,
} from "../../../src/cli/compose/testComparison.js";
import type { CommandRun } from "../../../src/cli/compose/testComparison.js";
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
const run = (text: string, code = 1, otherFailures = false): CommandRun => ({
  code,
  report: { tests: tests(text), otherFailures },
});
/** A run that left no report that can be read. */
const NO_REPORT: CommandRun = { code: 1, report: null };
const label = (name: string): string => `test/a.test.ts > suite > ${name}`;

describe("the tests of a command that failed twice with the fix", () => {
  const twice = (first: string, again: string) => {
    const found = failedTwice(run(first), run(again));
    return (
      found && [[...found.failing.values()].map((one) => one.label), [...found.unstable.values()]]
    );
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
    assert.equal(failedTwice(NO_REPORT, run("a!")), null);
    assert.equal(failedTwice(run("a!"), NO_REPORT), null);
  });
});

describe("a command that fails without the fix too", () => {
  const judge = (withFix: string, without: string, first = withFix) =>
    judgeTests(run(first), run(withFix), run(without));

  it("is old when every failing test fails there as well", () => {
    assert.deepEqual(judge("a b!", "a b!"), { kind: "old", old: [label("b")] });
    // The fix adds a test and repairs another.
    assert.deepEqual(judge("a b! c new", "a b! c!"), { kind: "old", old: [label("b")] });
  });

  it("names a test that fails only now and then with the fix and did not fail without it", () => {
    const old = { kind: "old", old: [label("b")] };
    // It holds nothing back, whichever run it failed in.
    const named = { ...old, unreliable: [label("a")] };
    assert.deepEqual(judge("a b!", "a b!", "a! b!"), named);
    assert.deepEqual(judge("a! b!", "a b!", "a b!"), named);
    assert.deepEqual(judge("a! b!", "b!", "a b!"), named, "the fix brought it");
    // It fails without the fix too, so the fix is not suspected.
    assert.deepEqual(judge("a b!", "a! b!", "a! b!"), old);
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
    assert.deepEqual(judge("", ""), { kind: "unclear" });
    assert.deepEqual(judge("a?", "a b!"), { kind: "unclear" }, "it loaded and was skipped");
  });

  it("is not judged by a report that is missing", () => {
    const old = run("a b!");
    assert.deepEqual(judgeTests(NO_REPORT, NO_REPORT, old), { kind: "unclear" });
    assert.deepEqual(judgeTests(NO_REPORT, old, old), { kind: "unclear" });
    assert.deepEqual(judgeTests(old, NO_REPORT, old), { kind: "unclear" });
    assert.deepEqual(judgeTests(old, old, NO_REPORT), { kind: "unclear" });
  });

  it("is not old beside a failure that belongs to no test", () => {
    const [plain, error] = [run("a b!"), run("a b!", 1, true)];
    for (const [first, again, without] of [
      [error, plain, plain],
      [plain, error, plain],
      [plain, plain, error],
      [error, error, error],
    ] as const) {
      assert.deepEqual(judgeTests(first, again, without), { kind: "unclear" });
    }
    // The exit code tells of something that the tests do not.
    const other = run("a b!", 2);
    assert.deepEqual(judgeTests(other, other, plain), { kind: "unclear" });
    assert.deepEqual(judgeTests(plain, plain, other), { kind: "unclear" });
    // A new failure of a test is known all the same.
    assert.deepEqual(judgeTests(run("a! b!", 2), run("a! b!", 2), plain), {
      ...{ kind: "the-fix", old: [label("b")] },
    });
  });

  it("is not old when a whole file fails on both sides", () => {
    const file = "test/b.test.ts";
    const load: ReportedTest = { path: [file], places: [file], outcome: "failed" };
    const broken: CommandRun = { code: 1, report: { tests: [load], otherFailures: false } };
    assert.deepEqual(judgeTests(broken, broken, broken), { kind: "unclear" });
    assert.deepEqual(judgeTests(broken, broken, run("a b!")).kind, "the-fix");
    // Some runners write the name of the test as its class too. That is no file.
    const twin: ReportedTest = { path: ["adds 1.5"], places: ["adds 1.5"], outcome: "failed" };
    const plain: CommandRun = { code: 1, report: { tests: [twin], otherFailures: false } };
    assert.equal(judgeTests(plain, plain, plain).kind, "old");
  });

  it("is not old when tests share a name and ended differently", () => {
    // The fix may have repaired the one and broken the other.
    assert.deepEqual(judge("a! a", "a a!"), { kind: "unclear" });
    assert.deepEqual(judge("a! a", "a! a!"), { kind: "unclear" });
    assert.deepEqual(judge("a! a!", "a! a!"), { kind: "old", old: [label("a")] });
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
      assert.deepEqual(judge(withFix, without), { kind: "unclear" }, `${withFix} / ${without}`);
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
      const [found] = withoutCopy({ tests: at(file), otherFailures: false }, copy).tests;
      assert.ok(found !== undefined);
      if (!root.includes(" ")) assert.deepEqual([found], wanted, file);
      assert.ok(!found.places.join("").includes(copy));
    }
  }
  const windows = "a\\b stays as it is";
  assert.equal(
    withoutCopy(
      { tests: [{ path: [windows], places: [], outcome: "passed" }], otherFailures: false },
      "c-1",
    ).tests[0]?.path[0],
    windows,
  );
});

it("a list of tests keeps the first names, cut, and counts them all", () => {
  const test: ReportedTest = { path: ["x".repeat(5_000)], places: [], outcome: "failed" };
  const long: CommandRun = { code: 1, report: { tests: [test], otherFailures: false } };
  const [found] = failedTwice(long, long)?.failing.values() ?? [];
  assert.equal(found?.label.length, 200);
  const { names, count } = named(Array.from({ length: 30 }, (_, index) => String(index)));
  assert.deepEqual([names.length, names[0], count], [20, "0", 30]);
});

describe("the test that proves a fix", () => {
  const FILE = "pkg/test/a.test.ts";
  const one = (outcome: ReportedTest["outcome"], ...places: string[]): ReportedTest => ({
    ...{ path: ["suite", "counts"], places, outcome },
  });
  const ended = (reported: ReportedTest[]): CommandRun => ({
    ...{ code: 1, report: { tests: reported, otherFailures: false } },
  });
  /** One command, with its runs in order. */
  const proved = (...runs: ReportedTest[][]) =>
    areProved([{ test: FILE, testName: "suite > counts" }], [runs.map(ended)]);

  it("has to run and to pass, in every run", () => {
    assert.equal(proved([one("passed", FILE)]), true);
    assert.equal(proved(), false);
    assert.equal(proved([]), false);
    assert.equal(areProved([{ test: FILE, testName: "counts" }], [[NO_REPORT]]), false);
    assert.equal(proved([one("skipped", FILE)]), false);
    assert.equal(proved([one("failed", FILE)], [one("passed", FILE)]), false);
    assert.equal(proved([one("passed", FILE)], []), false, "the last run counts");
  });

  it("is looked for in all commands", () => {
    const claim = [{ test: FILE, testName: "counts" }];
    assert.equal(areProved(claim, [[ended([])], [ended([one("passed", FILE)])], []]), true);
    const both = [[ended([one("passed", FILE)])], [ended([one("failed", FILE)])]];
    assert.equal(areProved(claim, both), false);
  });

  it("is sure with the exact path, whatever other files hold a test of that name", () => {
    const others = [one("failed", "other/test/a.test.ts"), one("passed", "a.test.ts")];
    for (const place of [FILE, `./${FILE}`, "pkg\\test\\a.test.ts"]) {
      assert.equal(proved([one("passed", place), ...others]), true, place);
      assert.equal(proved([one("failed", place), ...others]), false, place);
    }
    assert.equal(proved([one("passed", "pkg/test/b.test.ts")]), false);
    const inSuite: ReportedTest = { path: ["b.test.ts", "counts"], places: [], outcome: "passed" };
    assert.equal(areProved([{ test: FILE, testName: "counts" }], [[ended([inSuite])]]), false);
  });

  it("needs the only test of that name where the report gives a part of the path", () => {
    const short = one("passed", "test/a.test.ts");
    assert.equal(proved([short]), true);
    // It may be the test of another package.
    assert.equal(proved([short, one("passed", "other/test/a.test.ts")]), false);
    const claim = [{ test: FILE, testName: "counts" }];
    assert.equal(areProved(claim, [[ended([short])], [ended([short])]]), false);
  });

  it("is not in a file with a longer path that ends the same", () => {
    const claim = [{ test: "src/a.test.ts", testName: "counts" }];
    for (const place of ["pkg2/src/a.test.ts", "pkg2\\src\\a.test.ts", "/w/src/a.test.ts"]) {
      assert.equal(areProved(claim, [[ended([one("passed", place)])]]), false, place);
    }
    assert.equal(areProved(claim, [[ended([one("passed", "a.test.ts")])]]), true);
  });

  it("needs the only test of that name where the report gives only a class", () => {
    assert.equal(proved([one("passed", "pkg.test.a")]), true);
    assert.equal(proved([one("passed")]), true);
    assert.equal(proved([one("passed", "pkg.test.a"), one("passed", "pkg.test.b")]), false);
    assert.equal(proved([one("passed", "pkg.test.a"), one("skipped", "pkg.test.b")]), false);
  });

  it("is needed for every claimed fix", () => {
    const runs = [[ended([one("passed", FILE)])]];
    const good = { test: FILE, testName: "counts" };
    assert.equal(areProved([good, good], runs), true);
    for (const bad of [{}, { test: FILE }, { test: FILE, testName: "other" }]) {
      assert.equal(areProved([good, bad], runs), false);
    }
    assert.equal(areProved([], runs), false);
  });
});

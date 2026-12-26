import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  fileFailed,
  parseReport as parseWhole,
  testsNamed,
} from "../../../src/cli/compose/testReport.js";
import type { ReportFormat } from "../../../src/cli/compose/testReport.js";
import { assertLinear } from "../../util/growth.js";

const parseReport = (format: ReportFormat, text: string) => parseWhole(format, text)?.tests ?? null;

const FILE = "test/a.test.mjs";
const JUNIT = `<?xml version="1.0" encoding="utf-8"?>
<testsuites>\r
  <testsuite name="outer" tests="3">
    <testcase name="reads &lt;a> &#38; b" classname="outer"/>
    <testcase name="breaks"><failure message="no">at x</failure></testcase>
    <testcase name='waits'><skipped/></testcase>
    <testcase name="prints"><system-out><![CDATA[<testcase name="forged"/>]]></system-out></testcase>
  </testsuite>
  <!-- <testcase name="commented"/> -->
</testsuites>`;

const outcomes = (text: string | null, name: string): string[] => {
  const tests = text === null ? null : parseReport("junit", text);
  assert.ok(tests !== null);
  return testsNamed(tests, name, FILE).map((test) => test.outcome);
};

describe("a JUnit report", () => {
  it("gives each test's own outcome, found by name with or without its groups", () => {
    assert.deepEqual(outcomes(JUNIT, "reads <a> & b"), ["passed"]);
    assert.deepEqual(outcomes(JUNIT, "outer > breaks"), ["failed"]);
    assert.deepEqual(outcomes(JUNIT, "outer  waits"), ["skipped"]);
    assert.deepEqual(outcomes(JUNIT, "prints"), ["passed"]);
  });

  it("does not match part of a name, or read tests out of text and comments", () => {
    for (const name of ["reads", "break", "outer", "forged", "commented", ""]) {
      assert.deepEqual(outcomes(JUNIT, name), [], name);
    }
  });

  it("counts every test that shares the name", () => {
    const twice =
      '<testsuite><testcase name="a"/><testcase name="a"><error/></testcase></testsuite>';
    assert.deepEqual(outcomes(twice, "a"), ["passed", "failed"]);
  });

  it("never takes the entry of a file for a test", () => {
    for (const name of [FILE, `/work/repo/${FILE}`, `C:\\work\\test\\a.test.mjs`]) {
      assert.deepEqual(outcomes(`<testsuites><testcase name="${name}"/></testsuites>`, name), []);
    }
  });

  it("knows a file that failed to load from a test that failed", () => {
    const failed = (name: string): boolean => {
      const text = `<testsuites><testcase name="${name}"><failure/></testcase></testsuites>`;
      return fileFailed(parseReport("junit", text) ?? [], FILE);
    };
    assert.deepEqual([failed(FILE), failed(`/w/${FILE}`), failed("a")], [true, true, false]);
    const passed = parseReport("junit", `<testsuite><testcase name="${FILE}"/></testsuite>`);
    assert.equal(fileFailed(passed ?? [], FILE), false);
    const jest = { testResults: [{ name: `/w/${FILE}`, status: "failed", assertionResults: [] }] };
    assert.equal(fileFailed(parseReport("jest-json", JSON.stringify(jest)) ?? [], FILE), true);
  });

  it("refuses a report that is cut short or is none", () => {
    for (const text of [JUNIT.slice(0, -20), "", "# pass 5", "<html></html>"]) {
      assert.equal(parseReport("junit", text), null);
    }
  });

  it("refuses a report that is cut short in a comment, character data or an instruction", () => {
    const whole = `<testsuite><testcase name="a"/></testsuite>`;
    assert.equal(parseReport("junit", whole)?.length, 1);
    for (const part of ["<!-- a", "<![CDATA[ a", "<?a"]) {
      assert.equal(parseReport("junit", whole + part), null, part);
    }
  });

  it("reads a report in time that grows with its length", () => {
    for (const unit of ["<!--", "<![CDATA[", "<?", "<a ", '<a b="', '<a b="c" ', " "]) {
      const text = `<testsuite>${unit.repeat(Math.ceil(400_000 / unit.length))}`;
      const began = performance.now();
      assert.equal(parseReport("junit", text), null);
      assert.ok(performance.now() - began < 5_000, unit);
    }
  });
});

describe("a failure that belongs to no test", () => {
  const other = (format: ReportFormat, text: string) => parseWhole(format, text)?.otherFailures;
  const failed = '<testcase name="a"><failure/></testcase>';

  it("is an error of a group in a JUnit report, or a count that the tests do not explain", () => {
    for (const text of [
      `<testsuite><error message="no"/>${failed}</testsuite>`,
      `<testsuite failures="2">${failed}</testsuite>`,
      `<testsuite failures="1" errors='1'>${failed}</testsuite>`,
      `<testsuites errors="1"><testsuite failures="0">${'<testcase name="a"/>'}</testsuite></testsuites>`,
      `<testsuites>${`<testsuite>${failed}</testsuite>`}<testsuite errors="1"/></testsuites>`,
    ]) {
      assert.equal(other("junit", text), true, text);
    }
    for (const text of [
      JUNIT,
      `<testsuites failures="1"><testsuite failures="1">${failed}</testsuite></testsuites>`,
      `<testsuites failures="0"><testsuite>${failed}</testsuite></testsuites>`,
      `<testsuite failures="x">${failed}</testsuite>`,
    ]) {
      assert.equal(other("junit", text), false, text);
    }
  });

  it("is a failed file without a failed test in a Jest report", () => {
    const jest = (status: string, tests: string[], success = false) =>
      JSON.stringify({
        success,
        testResults: [
          {
            ...{ name: "/w/a.test.ts", status },
            assertionResults: tests.map((state) => ({ title: "a", status: state })),
          },
        ],
      });
    assert.equal(other("jest-json", jest("failed", ["passed"])), true);
    assert.equal(
      other("jest-json", jest("passed", ["passed"])),
      true,
      "the run failed, no test did",
    );
    assert.equal(other("jest-json", jest("failed", ["passed", "failed"])), false);
    assert.equal(other("jest-json", jest("passed", ["passed"], true)), false);
  });

  it("is an error of the file itself beside a failed test in a Jest report", () => {
    const jest = (message: string) =>
      JSON.stringify({
        success: false,
        testResults: [
          {
            ...{ name: "/w/a.test.ts", status: "failed", message },
            assertionResults: [{ title: "a", status: "failed" }],
          },
        ],
      });
    const test = "  ● s › a\n\n    expected 1\n\n";
    const hook = "  ● Test suite failed to run\n\n    the hook failed\n";
    const bold = "\u001b[1m● \u001b[22m";
    for (const message of [
      test + hook,
      hook + test,
      (test + hook).replaceAll("● ", bold),
      "the hook failed", // Vitest
    ]) {
      assert.equal(other("jest-json", jest(message)), true, message);
    }
    for (const message of ["", test, test + test, test.replaceAll("● ", bold)]) {
      assert.equal(other("jest-json", jest(message)), false, message);
    }
  });
});

describe("the names of a report", () => {
  const nested = (depth: number, name = "g"): string =>
    `${`<testsuite name="${name}">`.repeat(depth)}<testcase name="t"/>${"</testsuite>".repeat(depth)}`;

  it("are found with some or all of their groups, however they are spaced", () => {
    const text = `<testsuite name=" a  b "><testsuite name=""><testcase name="c › d"/></testsuite></testsuite>`;
    for (const name of ["d", "a", "b c > d", "a b", "x a b c d"]) {
      assert.deepEqual(outcomes(text, name), [], name);
    }
    for (const name of ["c d", "c > d", "a b c d", "a b › c  d"]) {
      assert.deepEqual(outcomes(text, name), ["passed"], name);
    }
  });

  it("make a report unreadable when the groups are too deep", () => {
    assert.deepEqual(outcomes(nested(100), `${"g ".repeat(100)}t`), ["passed"]);
    assert.equal(parseReport("junit", nested(101)), null);
    const entry = (depth: number) => ({
      ...{ title: "t", status: "passed", ancestorTitles: Array<string>(depth).fill("g") },
    });
    const jest = (depth: number): string =>
      JSON.stringify({ testResults: [{ assertionResults: [entry(depth)] }] });
    assert.equal(parseReport("jest-json", jest(100))?.length, 1);
    assert.equal(parseReport("jest-json", jest(101)), null);
  });

  it("are compared in time that grows with their length", () => {
    const find = (text: string, name: string) =>
      testsNamed(parseReport("junit", text) ?? [], name, FILE);
    assertLinear((name) => find(nested(1, "a"), name), [" ", " >", " > ", "a ", "a > "]);
    assertLinear((name) => find(nested(1, name), "a t"), [" ", " &gt;", " &gt; ", "a "]);
    const tests = (text: string): string =>
      `<testsuite name="${" ".repeat(20_000)}">${text}</testsuite>`;
    assertLinear((text) => find(tests(text), "a t"), ['<testcase name="t"/>']);
  });
});

describe("a Jest report", () => {
  it("gives each assertion's outcome", () => {
    const entry = (title: string, status: string) => ({ title, status, ancestorTitles: ["outer"] });
    const assertionResults = [entry("a", "passed"), entry("b", "failed"), entry("c", "pending")];
    const tests = parseReport("jest-json", JSON.stringify({ testResults: [{ assertionResults }] }));
    assert.ok(tests !== null);
    const outcome = (name: string) => testsNamed(tests, name, FILE).map((test) => test.outcome);
    assert.deepEqual(
      [outcome("outer › a"), outcome("b"), outcome("c")],
      [["passed"], ["failed"], ["skipped"]],
    );
    assert.equal(parseReport("jest-json", "{}"), null);
    assert.equal(parseReport("jest-json", "Tests: 5 passed"), null);
  });
});

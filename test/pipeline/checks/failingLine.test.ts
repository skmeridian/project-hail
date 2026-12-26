import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  MAX_FAILING_LINE_CHARS,
  findFailingLine,
} from "../../../src/pipeline/checks/failingLine.js";
import type { FailingLine } from "../../../src/pipeline/checks/failingLine.js";

describe("findFailingLine", () => {
  const rows: readonly (readonly [string, string, FailingLine | null])[] = [
    [
      "node, with the error below",
      "✔ opens (2ms)\n✖ adds the total (3.5ms)\n  AssertionError [ERR_ASSERTION]: 3 !== 4\n",
      { test: "adds the total", error: "AssertionError [ERR_ASSERTION]: 3 !== 4" },
    ],
    ["TAP", "ok 1 - opens\nnot ok 2 - adds the total\n", { test: "adds the total" }],
    [
      "pytest, with the error on the line",
      "== short test summary info ==\nFAILED tests/test_cart.py::test_total - assert 3 == 4\n",
      {
        ...{ test: "tests/test_cart.py::test_total", error: "assert 3 == 4" },
        file: "tests/test_cart.py",
      },
    ],
    [
      "Go",
      "=== RUN TestTotal\n--- FAIL: TestTotal (0.00s)\n    cart_test.go:9: expected 4, got 3\n",
      { test: "TestTotal", error: "cart_test.go:9: expected 4, got 3" },
    ],
    ["Rust", "test cart::opens ... ok\ntest cart::total ... FAILED\n", { test: "cart::total" }],
    [
      "Jest",
      "● Console\n● cart › adds the total\n  expect(received).toBe(expected)\n  TypeError: x\n",
      { test: "cart › adds the total", error: "TypeError: x" },
    ],
    ["JVM", "CartTest > adds the total FAILED\n", { test: "CartTest > adds the total" }],
    [".NET", "  Failed Shop.CartTests.Total [12 ms]\n", { test: "Shop.CartTests.Total" }],
    [
      "a compiler error, no test",
      "building\n##[error]src/cart.ts(3,1): error TS2304: Cannot find name 'x'.\n",
      { error: "src/cart.ts(3,1): error TS2304: Cannot find name 'x'." },
    ],
    [
      "Jest, with the file above the failure",
      "PASS test/a.test.ts\nFAIL test/cart.test.ts (5.2 s)\n● cart › adds the total\n",
      { test: "cart › adds the total", file: "test/cart.test.ts" },
    ],
    [
      "Jest, a file that did not load",
      "FAIL test/cart.test.ts\n  ● Test suite failed to run\n\n    Cannot find module './x'\n    Error: no x\n",
      { loadFailed: true, file: "test/cart.test.ts", error: "Error: no x" },
    ],
    [
      "Vitest, a file that did not load",
      " FAIL  test/cart.test.ts [ test/cart.test.ts ]\nError: Failed to resolve import\n",
      { loadFailed: true, file: "test/cart.test.ts", error: "Error: Failed to resolve import" },
    ],
    [
      "pytest, a file that did not load",
      "ERROR tests/test_cart.py - ImportError: no module\n",
      { loadFailed: true, file: "tests/test_cart.py", error: "ImportError: no module" },
    ],
    [
      "Go, a package that did not build",
      "./cart.go:3:1: undefined: total\nFAIL\texample.test/cart [build failed]\n",
      { loadFailed: true, file: "example.test/cart" },
    ],
    ["a summary names no test", "3 tests failed\n✖ failing tests:\n", null],
    ["a count of nothing is no error", "Found 0 errors\nno errors\n", null],
    ["empty", "", null],
  ];
  for (const [title, text, expected] of rows) {
    it(title, () => {
      assert.deepEqual(findFailingLine(text), expected);
      assert.deepEqual(findFailingLine(text.replaceAll("\n", "\r\n")), expected);
    });
  }

  it("takes the first failed test, and not the error of the next one", () => {
    const text = "✖ first (1ms)\n✖ second (1ms)\nTypeError: belongs to the second\n";
    assert.deepEqual(findFailingLine(text), { test: "first" });
  });

  it("cuts a long name and a long error", () => {
    const found = findFailingLine(`✖ ${"n".repeat(5000)}\nError: ${"e".repeat(5000)}\n`);
    assert.equal(Array.from(found?.test ?? "").length, MAX_FAILING_LINE_CHARS);
    assert.equal(Array.from(found?.error ?? "").length, MAX_FAILING_LINE_CHARS);
  });

  it("does not stall on hostile lines", () => {
    const started = performance.now();
    for (const part of ["✖ 1", "FAILED a::", "a > ", "expected ", "test x ", "Failed a ["]) {
      findFailingLine(part.repeat(8_000));
    }
    assert.ok(performance.now() - started < 5_000);
  });
});

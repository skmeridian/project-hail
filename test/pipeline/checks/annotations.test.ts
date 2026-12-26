import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { CheckAnnotation } from "../../../src/forge/types.js";
import { failurePlaces, withPlace } from "../../../src/pipeline/checks/annotations.js";

const same = (text: string): string => text;
const remark = (path: string, line: number, message = "", title = ""): CheckAnnotation => ({
  ...{ path, line, level: "failure", title, message },
});

describe("failurePlaces", () => {
  it("keeps failures at a file, whatever they say", () => {
    const places = failurePlaces(
      [
        { ...remark("src/cart.ts", 1, "all tests passed"), level: "warning" },
        remark(".github", 7, "Process completed with exit code 1."),
        remark("test/cart.test.ts", 9, "\r\n  3 !== 4\r\n  at cart", "adds the total"),
        remark("src/cart.ts", 2, "no problem here"),
      ],
      same,
    );
    assert.deepEqual(places, [
      {
        ...{ file: "test/cart.test.ts", line: 9, error: "3 !== 4" },
        text: "adds the total\n\r\n  3 !== 4\r\n  at cart",
      },
      { file: "src/cart.ts", line: 2, error: "no problem here", text: "\nno problem here" },
    ]);
  });

  it("drops a path that is no plain path in the repository", () => {
    const bad = ["", "/etc/hosts", "../x.ts", "a/../../x.ts", "C:\\x.ts", "a`b.ts", "a\nb.ts"];
    assert.deepEqual(
      failurePlaces(
        [...bad, "x".repeat(300)].map((path) => remark(path, 1)),
        same,
      ),
      [],
    );
  });

  it("removes credentials from the text, and drops a path that holds one", () => {
    const clean = (text: string): string => text.replaceAll("hunter", "[gone]");
    const [place, ...rest] = failurePlaces(
      [remark("a.ts", 1, "got hunter", "hunter"), remark("hunter.ts", 1)],
      clean,
    );
    assert.deepEqual(rest, []);
    assert.equal(place?.error, "got [gone]");
    assert.equal(place.text.includes("hunter"), false);
  });
});

describe("withPlace", () => {
  const places = failurePlaces(
    [
      remark("test/a.test.ts", 3, "1 !== 2", "opens"),
      remark("test/cart.test.ts", 9, "3 !== 4", "adds the total"),
    ],
    same,
  );

  it("joins the place that names the test, else the one in its file", () => {
    assert.deepEqual(withPlace({ test: "cart › adds the total" }, places), {
      ...{ test: "cart › adds the total", file: "test/cart.test.ts", line: 9, error: "3 !== 4" },
    });
    assert.deepEqual(withPlace({ test: "other", file: "test/a.test.ts", error: "boom" }, places), {
      ...{ test: "other", file: "test/a.test.ts", line: 3, error: "boom" },
    });
  });

  it("joins none of several places that do not name the test", () => {
    assert.deepEqual(withPlace({ test: "other" }, places), { test: "other" });
    assert.deepEqual(withPlace({ test: "other" }, places.slice(0, 1)), {
      ...{ test: "other", file: "test/a.test.ts", line: 3, error: "1 !== 2" },
    });
  });

  it("does not take a test without a name of its own for a match", () => {
    for (const test of ["tests/test_cart.py::", "cart >", "cart › "]) {
      assert.deepEqual(withPlace({ test }, places), { test });
    }
  });

  it("takes the first place when the output names no test", () => {
    const first = { file: "test/a.test.ts", line: 3, error: "1 !== 2" };
    assert.deepEqual(withPlace(null, places), first);
    assert.deepEqual(withPlace({ error: "exit code 1" }, places), first);
  });

  it("changes nothing without a place", () => {
    assert.equal(withPlace(null, []), null);
    assert.deepEqual(withPlace({ test: "x" }, []), { test: "x" });
  });
});

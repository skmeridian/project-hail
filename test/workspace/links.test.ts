import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { linksLeadingOut } from "../../src/workspace/links.js";

const out = (links: Record<string, string>): string[] =>
  linksLeadingOut(new Map(Object.entries(links)));

describe("linksLeadingOut", () => {
  it("leaves links alone that stay inside, whether their target exists or not", () => {
    const inside = {
      ...{ a: "b", "d/up": "../b", "d/e/root": "../..", here: ".", "d/dots": "..name/x" },
      ...{ through: "d/e/root/d/up", missing: "not/there" },
    };
    assert.deepEqual(out(inside), []);
  });

  it("names every link that leads out", () => {
    const names = {
      ...{
        one: "..",
        "d/two": "../../x",
        abs: "/x",
        drive: "C:\\x",
        back: "..\\x",
        unc: "\\\\h\\x",
      },
      ...{ late: "d/../../x" },
    };
    assert.deepEqual(out(names).sort(), Object.keys(names).sort());
  });

  it("follows links on the way, and names one that never ends", () => {
    // Read as text, `far` stays inside: three directories down, three up.
    assert.deepEqual(out({ "p/q/r": "../..", far: "p/q/r/../../../x" }), ["far"]);
    assert.deepEqual(out({ a: "b/x", b: "a" }), ["a", "b"]);
  });

  it("follows a link that another spelling of its name reaches on some systems", () => {
    assert.deepEqual(out({ "p/q/r": "../..", far: "P/Q/R/../../../x" }), ["far"]);
    assert.deepEqual(out({ "p/q/\u00e9": "../..", far: "p/q/e\u0301/../../../x" }), ["far"]);
    // One name there, two links here.
    assert.deepEqual(out({ "d/a": "x", "d/A": "y", b: "d/a" }), ["d/a", "d/A", "b"]);
    assert.deepEqual(out({ "d/a": "x", "D/B": "y", c: "d/b" }), []);
  });
});

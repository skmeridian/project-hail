import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  fingerprintFinding,
  fingerprinted,
  sameFinding,
} from "../../../src/pipeline/protocol/index.js";

const base = { title: "Retry loop never stops", file: "src/widgets/retry.ts", line: 40 };

describe("fingerprintFinding", () => {
  it("is stable and ignores wording noise and line numbers", () => {
    const print = fingerprintFinding(base, "internal");
    assert.match(print, /^fp1:[0-9a-f]{16}$/u);
    assert.equal(fingerprintFinding({ ...base }, "internal"), print);
    assert.equal(
      fingerprintFinding({ title: "  retry LOOP — never stops!", file: base.file }, "internal"),
      print,
    );
    assert.equal(
      fingerprintFinding({ title: base.title, file: "./src\\widgets\\retry.ts" }, "internal"),
      print,
    );
  });

  it("differs by title and by file", () => {
    const print = fingerprintFinding(base, "internal");
    assert.notEqual(fingerprintFinding({ ...base, title: "Retry loop leaks" }, "internal"), print);
    assert.notEqual(
      fingerprintFinding({ ...base, file: "src/widgets/other.ts" }, "internal"),
      print,
    );
    assert.notEqual(fingerprintFinding({ title: base.title }, "internal"), print);
  });

  it("never gives an internal and an external finding the same fingerprint", () => {
    assert.notEqual(fingerprintFinding(base, "internal"), fingerprintFinding(base, "reviewer-a"));
    assert.notEqual(fingerprintFinding(base, "reviewer-a"), fingerprintFinding(base, "reviewer-b"));
  });
});

describe("sameFinding", () => {
  const first = fingerprinted(base, "internal");

  it("matches within the line window and when a line is unknown", () => {
    assert.equal(sameFinding(first, fingerprinted({ ...base, line: 48 }, "internal")), true);
    assert.equal(sameFinding(first, fingerprinted({ ...base, line: 51 }, "internal")), false);
    assert.equal(sameFinding(first, fingerprinted({ ...base, line: 51 }, "internal"), 20), true);
    const noLine = fingerprinted({ title: base.title, file: base.file }, "internal");
    assert.equal("line" in noLine, false);
    assert.equal(sameFinding(first, noLine), true);
  });

  it("never matches across sources, however alike the findings are", () => {
    assert.equal(sameFinding(first, fingerprinted(base, "reviewer-a")), false);
    const forged = { ...fingerprinted(base, "reviewer-a"), fingerprint: first.fingerprint };
    assert.equal(sameFinding(first, forged), false);
  });
});

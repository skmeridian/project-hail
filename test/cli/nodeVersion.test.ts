import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { nodeTooOld } from "../../src/cli/nodeVersion.js";

describe("the Node version Hail starts with", () => {
  it("refuses an older one and names both versions", () => {
    for (const old of ["20.20.2", "22.13.9", "v18.0.0"]) {
      const why = nodeTooOld(old, ">=22.14");
      assert.match(why ?? "", /^Hail needs Node 22\.14\.0 or newer, and this is Node \d/u, old);
    }
    assert.match(nodeTooOld("22.14.0", ">=22.14.1") ?? "", /22\.14\.1/u);
  });

  it("accepts the required one and newer ones", () => {
    for (const fine of ["22.14.0", "22.15.0", "24.0.0"]) {
      assert.equal(nodeTooOld(fine, ">=22.14"), null, fine);
    }
  });

  it("understands what package.json asks for, and judges nothing it does not understand", () => {
    const text = readFileSync(new URL("../../package.json", import.meta.url), "utf8");
    const { engines } = JSON.parse(text) as { engines: { node: string } };
    assert.notEqual(nodeTooOld("1.0.0", engines.node), null);
    for (const other of [undefined, "", "^22 || ^24"])
      assert.equal(nodeTooOld("1.0.0", other), null);
  });
});

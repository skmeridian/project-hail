import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { assertLinear } from "./growth.js";

describe("assertLinear", () => {
  it("tells time in proportion to the length from time that grows with its square", () => {
    const passes = (text: string, times: number): number => {
      let sum = 0;
      for (let pass = 0; pass < times; pass += 1) {
        for (let i = 0; i < text.length; i += 1) sum += text.charCodeAt(i);
      }
      return sum;
    };
    assertLinear((text) => passes(text, 100), ["a", "ab"]);
    assert.throws(() => {
      assertLinear((text) => passes(text, text.length / 40), ["a"]);
    }, /"a": .* ms, then .* ms/u);
  });
});

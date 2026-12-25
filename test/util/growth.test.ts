import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { assertLinear } from "./growth.js";

describe("assertLinear", () => {
  it("tells time in proportion to the length from time that grows with its square", () => {
    // The reader answers with the milliseconds it is taken to need.
    const stated = (run: () => unknown): number => Number(run());
    assertLinear((text) => text.length / 100, ["a", "ab"], undefined, stated);
    assert.throws(() => {
      assertLinear((text) => text.length ** 2 / 1_000_000, ["a"], undefined, stated);
    }, /"a": 625\.0 ms, then 10000\.0 ms/u);
  });

  it("measures the time of a real reader", () => {
    assertLinear((text) => text.split("a").length, ["ab"]);
  });
});

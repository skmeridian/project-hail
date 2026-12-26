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

  it("takes a time near zero for one step of a coarse clock", () => {
    const times = (short: number, long: number) => (): void => {
      const stated = (run: () => unknown): number => Number(run());
      const read = (text: string): number => (text.length > 25_000 ? long : short);
      assertLinear(read, ["a"], undefined, stated);
    };
    times(0, 62)();
    times(0, 144)();
    assert.throws(times(0, 160), /0\.0 ms, then 160\.0 ms/u);
    assert.throws(times(20, 200), /20\.0 ms, then 200\.0 ms/u);
  });

  it("measures the time of a real reader", () => {
    assertLinear((text) => text.split("a").length, ["ab"]);
  });
});

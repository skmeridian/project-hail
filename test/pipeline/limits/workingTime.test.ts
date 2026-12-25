import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { workingMs } from "../../../src/pipeline/limits/workingTime.js";

const at = (ms: number): Date => new Date(ms);
const worked = (...pauses: [number, number][]): number =>
  workingMs(
    at(100),
    at(200),
    pauses.map(([from, to]) => ({ from: at(from), to: at(to) })),
  );

describe("workingMs", () => {
  it("takes away what was parked inside the span, and nothing else", () => {
    assert.equal(worked(), 100);
    assert.equal(worked([120, 150]), 70);
    assert.equal(worked([0, 110], [190, 900]), 80);
    assert.equal(worked([0, 100], [200, 300], [160, 140]), 100);
    assert.equal(worked([0, 900]), 0);
  });

  it("counts overlapping and nested pauses once, in any order", () => {
    assert.equal(worked([130, 160], [110, 140]), 50);
    assert.equal(worked([110, 180], [120, 130], [120, 130]), 30);
  });

  it("ignores a pause nobody can read, and answers NaN without a start", () => {
    assert.equal(worked([Number.NaN, 150], [120, Number.NaN]), 100);
    assert.ok(Number.isNaN(workingMs(at(Number.NaN), at(200), [])));
  });
});

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { workingMs } from "../../../src/pipeline/limits/workingTime.js";

const at = (ms: number): Date => new Date(ms);
const worked = (...spans: [number, number | null][]): number =>
  workingMs(
    at(100),
    at(200),
    spans.map(([from, to]) => ({ from: at(from), to: to === null ? null : at(to) })),
  );

describe("workingMs", () => {
  it("adds up what ran between the two times, and nothing else", () => {
    assert.equal(worked(), 0);
    assert.equal(worked([120, 150], [160, 165]), 35);
    assert.equal(worked([0, 110], [190, 900]), 20);
    assert.equal(worked([0, 100], [200, 300]), 0);
  });

  it("a job that is still running counts up to now", () => {
    assert.equal(worked([180, null]), 20);
    assert.equal(worked([250, null]), 0);
  });

  it("answers NaN when a time cannot be read", () => {
    assert.ok(Number.isNaN(worked([Number.NaN, 150])));
    assert.ok(Number.isNaN(workingMs(at(Number.NaN), at(200), [])));
  });
});

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createMemoryGate,
  decideMemoryGate,
  systemMemoryProbe,
} from "../../src/core/memoryGate.js";

const GIB = 1024 ** 3;
const policy = { minAvailableBytes: GIB, minAvailableFraction: 0.1 };

describe("decideMemoryGate", () => {
  it("never holds an idle worker, however little memory is left", () => {
    assert.deepEqual(decideMemoryGate({ availableBytes: 1, totalBytes: 64 * GIB }, 0, policy), {
      hold: false,
    });
  });

  it("holds a busy worker below the byte floor", () => {
    assert.deepEqual(
      decideMemoryGate({ availableBytes: GIB - 1, totalBytes: 4 * GIB }, 1, policy),
      { hold: true, reason: "low-available-bytes" },
    );
  });

  it("holds a busy worker below the fraction floor", () => {
    assert.deepEqual(
      decideMemoryGate({ availableBytes: 2 * GIB, totalBytes: 64 * GIB }, 2, policy),
      { hold: true, reason: "low-available-fraction" },
    );
  });

  it("does not hold with enough memory", () => {
    assert.equal(
      decideMemoryGate({ availableBytes: 8 * GIB, totalBytes: 16 * GIB }, 3, policy).hold,
      false,
    );
  });

  it("fails closed: holds a busy worker when memory cannot be read", () => {
    const unreadable = { hold: true, reason: "memory-unreadable" };
    for (const sample of [
      { availableBytes: Number.NaN, totalBytes: 16 * GIB },
      { availableBytes: -1, totalBytes: 16 * GIB },
      { availableBytes: Number.POSITIVE_INFINITY, totalBytes: 16 * GIB },
      { availableBytes: 8 * GIB, totalBytes: 0 },
      { availableBytes: 8 * GIB, totalBytes: Number.NaN },
    ]) {
      assert.deepEqual(decideMemoryGate(sample, 3, policy), unreadable);
      // An idle worker is still never held, so an unreadable probe cannot stop the worker.
      assert.deepEqual(decideMemoryGate(sample, 0, policy), { hold: false });
    }
    // The total is needed only for the fraction check.
    const bytesOnly = { minAvailableBytes: GIB, minAvailableFraction: 0 };
    assert.equal(
      decideMemoryGate({ availableBytes: 8 * GIB, totalBytes: 0 }, 3, bytesOnly).hold,
      false,
    );
  });

  it("treats a zero threshold as a disabled check", () => {
    const off = { minAvailableBytes: 0, minAvailableFraction: 0 };
    assert.equal(decideMemoryGate({ availableBytes: 1, totalBytes: GIB }, 5, off).hold, false);
  });
});

describe("createMemoryGate", () => {
  it("holds a busy worker, and never an idle one, when the probe throws", () => {
    const gate = createMemoryGate(
      {
        sample() {
          throw new Error("unreadable");
        },
      },
      policy,
    );
    assert.deepEqual(gate(4), { hold: true, reason: "memory-unreadable" });
    assert.deepEqual(gate(0), { hold: false });
  });

  it("reads a plausible sample from the real probe on this platform", () => {
    const sample = systemMemoryProbe().sample();
    assert.ok(sample.totalBytes > 0);
    assert.ok(sample.availableBytes >= 0);
  });
});

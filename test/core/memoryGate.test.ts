import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createMemoryGate, decideMemoryGate } from "../../src/core/memoryGate.js";

const GIB = 1024 ** 3;
const policy = { minAvailableBytes: 2 * GIB };

describe("decideMemoryGate", () => {
  it("never holds a worker that runs no agent, however little memory is left", () => {
    assert.deepEqual(decideMemoryGate({ availableBytes: 1 }, { running: 0, starting: 0 }, policy), {
      hold: false,
    });
  });

  it("holds below the minimum and not at it", () => {
    const load = { running: 1, starting: 0 };
    assert.deepEqual(decideMemoryGate({ availableBytes: 2 * GIB - 1 }, load, policy), {
      hold: true,
      reason: "low-memory",
    });
    assert.deepEqual(decideMemoryGate({ availableBytes: 2 * GIB }, load, policy), { hold: false });
  });

  it("sets one more minimum aside for each agent that has only just started", () => {
    const sample = { availableBytes: 5 * GIB };
    assert.equal(decideMemoryGate(sample, { running: 2, starting: 0 }, policy).hold, false);
    assert.equal(decideMemoryGate(sample, { running: 2, starting: 1 }, policy).hold, false);
    assert.equal(decideMemoryGate(sample, { running: 2, starting: 2 }, policy).hold, true);
  });

  it("fails closed when memory cannot be read", () => {
    for (const availableBytes of [Number.NaN, -1, Number.POSITIVE_INFINITY]) {
      assert.deepEqual(decideMemoryGate({ availableBytes }, { running: 1, starting: 0 }, policy), {
        hold: true,
        reason: "memory-unreadable",
      });
    }
  });

  it("treats a zero minimum as disabled", () => {
    const off = { minAvailableBytes: 0 };
    assert.equal(
      decideMemoryGate({ availableBytes: 0 }, { running: 5, starting: 5 }, off).hold,
      false,
    );
  });
});

describe("createMemoryGate", () => {
  it("holds a worker that runs an agent, and no other, when the probe throws", () => {
    const gate = createMemoryGate(
      {
        sample() {
          throw new Error("unreadable");
        },
      },
      policy,
    );
    assert.deepEqual(gate({ running: 1, starting: 0 }), {
      hold: true,
      reason: "memory-unreadable",
    });
    assert.deepEqual(gate({ running: 0, starting: 0 }), { hold: false });
  });
});

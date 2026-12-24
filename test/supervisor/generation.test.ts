import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  GENERATION_EVENTS,
  GENERATION_STATES,
  directiveFor,
  isGenerationState,
  isLegalMove,
  isTerminal,
  nextState,
} from "../../src/supervisor/generation.js";
import type { GenerationEvent, GenerationState } from "../../src/supervisor/generation.js";

// The whole machine, written out. Every pair not listed here must be refused.
const ALLOWED: readonly (readonly [GenerationState, GenerationEvent, GenerationState])[] = [
  ["starting", "spawned", "probing"],
  ["starting", "launch-failed", "rejected"],
  ["starting", "process-exited", "rejected"],
  ["probing", "probe-passed", "live"],
  ["probing", "probe-failed", "rejected"],
  ["probing", "process-exited", "rejected"],
  ["live", "drain-requested", "draining"],
  ["live", "process-exited", "exited"],
  ["draining", "process-exited", "exited"],
];

describe("generation state machine", () => {
  for (const state of GENERATION_STATES) {
    for (const event of GENERATION_EVENTS) {
      const expected = ALLOWED.find(([from, on]) => from === state && on === event)?.[2] ?? null;
      it(`${state} + ${event} -> ${expected ?? "refused"}`, () => {
        assert.equal(nextState(state, event), expected);
      });
    }
  }

  it("reaches live only through a passed probe", () => {
    const ways = GENERATION_STATES.flatMap((state) =>
      GENERATION_EVENTS.filter((event) => nextState(state, event) === "live").map(
        (event) => `${state}+${event}`,
      ),
    );
    assert.deepEqual(ways, ["probing+probe-passed"]);
  });

  it("never leaves a terminal state", () => {
    for (const state of GENERATION_STATES.filter(isTerminal)) {
      for (const event of GENERATION_EVENTS) assert.equal(nextState(state, event), null);
    }
    assert.deepEqual(GENERATION_STATES.filter(isTerminal), ["exited", "rejected"]);
  });

  it("a process exit ends every non-terminal state, and only a once-live one as exited", () => {
    assert.equal(nextState("starting", "process-exited"), "rejected");
    assert.equal(nextState("probing", "process-exited"), "rejected");
    assert.equal(nextState("live", "process-exited"), "exited");
    assert.equal(nextState("draining", "process-exited"), "exited");
  });

  it("isLegalMove agrees with the table", () => {
    for (const from of GENERATION_STATES) {
      for (const to of GENERATION_STATES) {
        const expected = ALLOWED.some(([a, , b]) => a === from && b === to);
        assert.equal(isLegalMove(from, to), expected, `${from} -> ${to}`);
      }
    }
  });

  it("recognises only real states", () => {
    assert.equal(isGenerationState("live"), true);
    assert.equal(isGenerationState("LIVE"), false);
    assert.equal(isGenerationState(null), false);
    assert.equal(isGenerationState(3), false);
  });
});

describe("claim directive", () => {
  const cases: readonly (readonly [GenerationState | null, string])[] = [
    ["starting", "hold"],
    ["probing", "hold"],
    ["live", "claim"],
    ["draining", "drain"],
    ["exited", "drain"],
    ["rejected", "drain"],
    [null, "drain"],
  ];
  for (const [state, expected] of cases) {
    it(`${state ?? "unknown generation"} -> ${expected}`, () => {
      assert.equal(directiveFor(state), expected);
    });
  }
});

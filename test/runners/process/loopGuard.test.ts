import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { LoopGuard } from "../../../src/runners/process/loopGuard.js";
import type { AgentEvent } from "../../../src/runners/types.js";

const tool = (name: string, input?: unknown): AgentEvent => ({ kind: "tool", name, input });
const text = (value: string): AgentEvent => ({ kind: "text", text: value });

function firstReason(guard: LoopGuard, events: readonly AgentEvent[]): [number, string] | null {
  for (const [index, event] of events.entries()) {
    const reason = guard.observe(event);
    if (reason !== null) return [index, reason];
  }
  return null;
}

describe("LoopGuard", () => {
  it("stops at the same tool call repeated in a row, results in between or not", () => {
    const guard = new LoopGuard({ maxRepeatedToolCalls: 3 });
    const events = [
      tool("run", { cmd: "pnpm test" }),
      { kind: "tool-result", ok: false } as const,
      text("Let me try again."),
      tool("run", { cmd: "pnpm test" }),
      tool("run", { cmd: "pnpm test" }),
    ];
    assert.deepEqual(firstReason(guard, events), [
      4,
      "the same tool call was made 3 times in a row",
    ]);
  });

  it("does not stop for different calls to the same tool", () => {
    const guard = new LoopGuard({ maxRepeatedToolCalls: 3 });
    const events = [1, 2, 3, 4, 5].map((n) => tool("read", { path: `src/file-${String(n)}.ts` }));
    assert.equal(firstReason(guard, events), null);
  });

  it("stops past the turn cap, counted or reported", () => {
    const counted = new LoopGuard({ maxTurns: 2, maxRepeatedToolCalls: 0 });
    assert.deepEqual(firstReason(counted, [tool("a"), tool("b"), tool("c")]), [
      2,
      "more than 2 tool calls in one run",
    ]);
    const reported = new LoopGuard({ maxTurns: 2 });
    const step: AgentEvent = { kind: "usage", turns: 1 };
    assert.deepEqual(firstReason(reported, [step, step, step]), [
      2,
      "more than 2 turns in one run",
    ]);
  });

  it("stops at the same output repeated in a row, ignoring blank lines", () => {
    const guard = new LoopGuard({ maxRepeatedOutput: 3 });
    const line = (value: string): AgentEvent => ({ kind: "raw", stream: "stdout", line: value });
    const events = [line("retrying"), line(""), line("retrying"), text("retrying")];
    assert.deepEqual(firstReason(guard, events), [
      3,
      "the same output was repeated 3 times in a row",
    ]);
  });

  it("takes calls that do not say what they do for no repetition, and counts them apart", () => {
    const guard = new LoopGuard({ maxTurns: 20, maxRepeatedToolCalls: 3 });
    const wrapped = Array.from({ length: 20 }, (_, n) => [tool("exec"), tool("shell", n)]).flat();
    assert.equal(firstReason(guard, wrapped), null);
    assert.equal(guard.observe(tool("exec")), "more than 20 tool calls in one run");
  });

  it("reports once, and a zero limit is off", () => {
    const guard = new LoopGuard({ maxRepeatedToolCalls: 2 });
    assert.equal(guard.observe(tool("a", {})), null);
    assert.notEqual(guard.observe(tool("a", {})), null);
    assert.equal(guard.observe(tool("a", {})), null);

    const off = new LoopGuard({ maxTurns: 0, maxRepeatedToolCalls: 0, maxRepeatedOutput: 0 });
    const many = Array.from({ length: 1_000 }, () => tool("a", {}));
    assert.equal(firstReason(off, many), null);
  });
});

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { AgentRunProgress } from "../../../src/core/types.js";
import { RunProgress } from "../../../src/runners/process/runProgress.js";
import { FakeClock } from "../../fakes/clock.js";

function setup() {
  const clock = new FakeClock();
  const written: AgentRunProgress[] = [];
  const progress = new RunProgress(clock, (made) => void written.push(made));
  return { clock, written, progress };
}

describe("RunProgress", () => {
  it("writes the first sign after each quarter of a minute, not every one", () => {
    const { clock, written, progress } = setup();
    for (let second = 0; second < 60; second += 1) {
      clock.advance(1_000);
      progress.sign();
    }
    assert.equal(written.length, 4);
    assert.equal(written[0]?.tool, null);
  });

  it("writes a tool call that is followed by silence, with the time it started", () => {
    const { clock, written, progress } = setup();
    clock.advance(3_000);
    progress.sign();
    const since = clock.now();
    progress.event({ kind: "tool", id: "a", name: "Bash", input: "npm test -- secret-name" });
    assert.equal(written.length, 0);
    clock.advance(12_000);
    assert.deepEqual(written, [{ lastActivityAt: since, tool: { name: "Bash", since } }]);
    clock.advance(600_000);
    assert.equal(written.length, 1, "silence is not written as a sign of life");
  });

  it("names only tools it knows: the name is the agent's own output", () => {
    const names = ["command_execution", "run_terminal_cmd", "mcp__private__deploy", "Bash is hung"];
    const said = names.map((name) => {
      const { clock, written, progress } = setup();
      progress.event({ kind: "tool", id: "a", name });
      clock.advance(15_000);
      return written[0]?.tool?.name;
    });
    assert.deepEqual(said, ["command_execution", "run_terminal_cmd", "other", "other"]);
  });

  it("writes that the call ended", () => {
    const { clock, written, progress } = setup();
    progress.event({ kind: "tool", id: "a", name: "Bash" });
    clock.advance(15_000);
    progress.event({ kind: "tool-result", id: "a" });
    clock.advance(15_000);
    assert.deepEqual(
      written.map((made) => made.tool?.name ?? null),
      ["Bash", null],
    );
  });

  it("writes nothing after it was stopped", () => {
    const { clock, written, progress } = setup();
    progress.event({ kind: "tool", id: "a", name: "Bash" });
    progress.stop();
    progress.event({ kind: "tool", id: "b", name: "Read" });
    clock.advance(60_000);
    progress.sign();
    assert.deepEqual(written, []);
  });
});

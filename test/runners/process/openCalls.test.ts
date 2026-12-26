import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { OpenCalls } from "../../../src/runners/process/openCalls.js";
import type { AgentEvent } from "../../../src/runners/types.js";

/** Feeds events one second apart. */
function follow(...events: AgentEvent[]): OpenCalls {
  const calls = new OpenCalls();
  events.forEach((event, second) => calls.observe(event, new Date(second * 1_000)));
  return calls;
}
const tool = (name: string, id?: string): AgentEvent => ({
  kind: "tool",
  name,
  ...(id === undefined ? {} : { id }),
});

describe("OpenCalls", () => {
  it("names the call that has waited longest until its own result comes", () => {
    assert.equal(follow(tool("read", "a"), tool("bash", "b")).oldest?.name, "read");
    const left = follow(tool("read", "a"), tool("bash", "b"), { kind: "tool-result", id: "a" });
    assert.deepEqual([left.oldest?.name, left.oldest?.since], ["bash", 1_000]);
  });

  it("names the command inside a wrapper that does not say what it does", () => {
    const command: AgentEvent = { kind: "tool", id: "b", name: "shell", input: "git fetch" };
    const calls = follow(tool("exec", "a"), command);
    assert.deepEqual([calls.oldest?.name, calls.oldest?.since], ["shell", 1_000]);
    calls.observe({ kind: "tool-result", id: "b" }, new Date(2_000));
    assert.equal(calls.oldest?.name, "exec");
  });

  it("does not guess which of several calls a result without an id ends", () => {
    const calls = follow(tool("read", "a"), tool("bash", "b"), { kind: "tool-result" });
    assert.equal(calls.oldest?.name, "read");
    assert.equal(follow(tool("read", "a"), { kind: "tool-result" }).oldest, undefined);
  });

  it("holds nothing open once the agent went on without ids, or gave its answer", () => {
    assert.equal(follow(tool("read"), { kind: "text", text: "next" }).oldest, undefined);
    assert.equal(follow(tool("read"), tool("bash")).oldest?.name, "bash");
    assert.equal(follow(tool("read", "a"), { kind: "text", text: "x" }).oldest?.name, "read");
    assert.equal(follow(tool("read", "a"), { kind: "final" }).oldest, undefined);
  });
});

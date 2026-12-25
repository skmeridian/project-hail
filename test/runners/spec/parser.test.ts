import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createParser } from "../../../src/runners/spec/parser.js";
import { parseAdapterSpec } from "../../../src/runners/spec/schema.js";
import { exampleSpec, exit } from "./example.js";

const spec = parseAdapterSpec(exampleSpec);
const line = (value: unknown): string => JSON.stringify(value);

describe("createParser (jsonl)", () => {
  it("maps events through the rules, including arrays and alternatives", () => {
    const parser = createParser(spec);
    assert.deepEqual(parser.onStdout(line({ type: "start", model: "example-model" })), [
      { kind: "init", model: "example-model" },
    ]);
    const parts = [
      { kind: "text", text: "Looking. " },
      { kind: "call", id: "c1", name: "read", input: { path: "src/a.ts" } },
      { kind: "other" },
    ];
    assert.deepEqual(parser.onStdout(line({ type: "message", parts })), [
      { kind: "text", text: "Looking. " },
      { kind: "tool", name: "read", id: "c1", input: { path: "src/a.ts" } },
    ]);
    assert.deepEqual(parser.onStdout(line({ type: "tool_done", id: "c1", output: "ok" })), [
      { kind: "tool-result", id: "c1", ok: true, output: "ok" },
    ]);
    assert.deepEqual(parser.onStdout(line({ type: "tool_done", id: "c2", failed: true })), [
      { kind: "tool-result", id: "c2", ok: false },
    ]);
  });

  it("keeps array elements in their original order across rules", () => {
    const parser = createParser(spec);
    const parts = [
      { kind: "call", id: "c1", name: "read" },
      { kind: "text", text: "after the call" },
      { kind: "call", id: "c2", name: "list" },
    ];
    const events = parser.onStdout(line({ type: "message", parts }));
    assert.deepEqual(
      events.map((event) => event.kind),
      ["tool", "text", "tool"],
    );
  });

  it("lets one event emit both usage and the final answer", () => {
    const parser = createParser(spec);
    const done = { type: "done", answer: "All good.", usage: { in: 120, out: 30 }, cost: 0.01 };
    assert.deepEqual(parser.onStdout(line(done)), [
      { kind: "usage", inputTokens: 120, outputTokens: 30, costUsd: 0.01 },
      { kind: "final", text: "All good." },
    ]);
    assert.equal(parser.finish(exit({ exitCode: 0 })).finalMessage, "All good.");
  });

  it("never reports a usage figure that is not a number", () => {
    const parser = createParser(spec);
    const done = { type: "done", usage: { in: "many", out: -1 } };
    assert.deepEqual(parser.onStdout(line(done)), [{ kind: "final" }]);
  });

  it("adds up the parts of a count that are there, and reports nothing when none is", () => {
    const summed = parseAdapterSpec({
      command: "widget-agent",
      args: [["{profile}"]],
      prompt: { via: "stdin" },
      profiles: { "read-only": { enforcement: "prompt-only" } },
      auth: { "api-key": {} },
      output: {
        format: "jsonl",
        events: [{ when: { type: "end" }, emit: "usage", fields: { inputTokens: "u.a + u.b|c" } }],
        final: { from: ["event"] },
      },
    });
    const usage = (event: object) =>
      createParser(summed).onStdout(JSON.stringify({ type: "end", ...event }));
    assert.deepEqual(usage({ u: { a: 4, b: 30 } }), [{ kind: "usage", inputTokens: 34 }]);
    assert.deepEqual(usage({ u: { a: 4 }, c: 5 }), [{ kind: "usage", inputTokens: 9 }]);
    assert.deepEqual(usage({ u: { a: 4, b: "30" } }), [{ kind: "usage", inputTokens: 4 }]);
    assert.ok(usage({ u: {} }).every((event) => event.kind !== "usage"));
  });

  it("keeps unknown and malformed lines as raw events and never throws", () => {
    const parser = createParser(spec);
    for (const text of [line({ type: "novel" }), "not json", "[1,2]", "42", '{"type":']) {
      assert.deepEqual(parser.onStdout(text), [{ kind: "raw", stream: "stdout", line: text }]);
    }
    assert.deepEqual(parser.onStdout(""), []);
    assert.deepEqual(parser.onStdout(line({ type: "ping" })), []);
    assert.deepEqual(parser.onStdout(line({ type: "message", parts: "oops" })), [
      { kind: "raw", stream: "stdout", line: line({ type: "message", parts: "oops" }) },
    ]);
  });

  it("accepts CRLF line endings", () => {
    const parser = createParser(spec);
    const events = parser.onStdout(`${line({ type: "done", answer: "Done." })}\r`);
    assert.deepEqual(events, [{ kind: "final", text: "Done." }]);
    assert.deepEqual(parser.onStderr("warn\r"), [{ kind: "raw", stream: "stderr", line: "warn" }]);
  });

  it("does not read inherited properties from an event", () => {
    const parser = createParser(spec);
    const events = parser.onStdout(line({ type: "start", model: undefined }));
    assert.deepEqual(events, [{ kind: "init" }]);
    const tricky = parseAdapterSpec({
      ...exampleSpec,
      output: {
        format: "jsonl",
        events: [{ emit: "text", fields: { text: "constructor.name" } }],
        final: { from: ["text-all"] },
      },
    });
    assert.deepEqual(createParser(tricky).onStdout("{}"), []);
  });

  it("takes the final answer from the first non-empty source", () => {
    const parser = createParser(spec);
    parser.onStdout(line({ type: "message", parts: [{ kind: "text", text: "part one, " }] }));
    parser.onStdout(line({ type: "message", parts: [{ kind: "text", text: "part two" }] }));
    assert.equal(parser.finish(exit()).finalMessage, "part one, part two");
    parser.onStdout(line({ type: "done", answer: "from event" }));
    assert.equal(parser.finish(exit()).finalMessage, "from event");
    const withFile = exit({}, { "last.txt": "  from file\r\n" });
    assert.equal(parser.finish(withFile).finalMessage, "from file");
  });

  it("gives an empty final answer when the agent gave none, whatever the exit code", () => {
    const parser = createParser(spec);
    parser.onStdout(line({ type: "start" }));
    assert.equal(parser.finish(exit({ exitCode: 0 })).finalMessage, "");
  });

  it("does not use a failed final event's text as the answer", () => {
    const parser = createParser(spec);
    const events = parser.onStdout(line({ type: "done", answer: "quota gone", failed: true }));
    assert.deepEqual(events, [{ kind: "final", text: "quota gone", isError: true }]);
    assert.equal(parser.finish(exit()).finalMessage, "");
  });
});

describe("createParser (text)", () => {
  const text = parseAdapterSpec({
    ...exampleSpec,
    output: {
      format: "text",
      final: { from: ["text-all"] },
      final_signal: { stream: "stderr", pattern: "^session complete$" },
    },
  });

  it("turns stdout lines into text and joins them as the final answer", () => {
    const parser = createParser(text);
    assert.deepEqual(parser.onStdout("first"), [{ kind: "text", text: "first" }]);
    parser.onStdout('{"type":"done"}');
    assert.equal(parser.finish(exit()).finalMessage, 'first\n{"type":"done"}');
  });

  it("emits the final signal once, from the configured stream only", () => {
    const parser = createParser(text);
    assert.deepEqual(parser.onStdout("session complete"), [
      { kind: "text", text: "session complete" },
    ]);
    assert.deepEqual(parser.onStderr("Session Complete"), [
      { kind: "raw", stream: "stderr", line: "Session Complete" },
      { kind: "final" },
    ]);
    assert.equal(parser.onStderr("session complete").length, 1);
  });

  it("emits exactly one final event per answered run: from the output, or else at the exit", () => {
    const silent = createParser(text);
    silent.onStdout("the answer");
    assert.deepEqual(silent.finish(exit()), {
      finalMessage: "the answer",
      events: [{ kind: "final", text: "the answer" }],
    });
    const signalled = createParser(text);
    signalled.onStdout("the answer");
    signalled.onStderr("session complete");
    assert.deepEqual(signalled.finish(exit()), { finalMessage: "the answer" });
    assert.deepEqual(createParser(text).finish(exit()), { finalMessage: "" });
  });
});

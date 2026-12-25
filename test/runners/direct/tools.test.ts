import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { ToolError } from "../../../src/runners/direct/toolHost.js";
import { executeTool, toolSpecsFor } from "../../../src/runners/direct/tools.js";
import type { ToolCall } from "../../../src/runners/direct/types.js";
import { FakeToolHost } from "./fakes.js";

const live = new AbortController().signal;

function call(
  name: string,
  input: Record<string, unknown> | undefined,
  inputError?: string,
): ToolCall {
  return { id: "call_1", name, input, ...(inputError === undefined ? {} : { inputError }) };
}

describe("toolSpecsFor", () => {
  const names = (host: { canWrite: boolean; commands: readonly string[] }) =>
    toolSpecsFor(host).map((spec) => spec.name);

  it("offers a read-only run exactly the three read tools, whatever else is configured", () => {
    assert.deepEqual(names({ canWrite: false, commands: [] }), ["read_file", "list_dir", "search"]);
    assert.deepEqual(names({ canWrite: false, commands: ["git commit"] }), [
      "read_file",
      "list_dir",
      "search",
    ]);
  });

  it("offers a write run the edit tool, and the command tool only with an allow-list", () => {
    assert.deepEqual(names({ canWrite: true, commands: [] }), [
      "read_file",
      "list_dir",
      "search",
      "apply_edit",
    ]);
    const specs = toolSpecsFor({ canWrite: true, commands: ["git add -- {paths}", "git commit"] });
    assert.equal(specs.at(-1)?.name, "run_command");
    assert.match(
      specs.at(-1)?.description ?? "",
      /one of these shapes.*: git add -- \{paths\}; git commit\./u,
    );
  });

  it("declares closed JSON Schema objects", () => {
    for (const spec of toolSpecsFor({ canWrite: true, commands: ["x"] })) {
      assert.equal(spec.parameters["type"], "object");
      assert.equal(spec.parameters["additionalProperties"], false);
    }
  });
});

describe("executeTool", () => {
  it("formats a file with line numbers", async () => {
    const host = new FakeToolHost({ files: { "src/a.ts": "one\ntwo" } });
    const result = await executeTool(host, call("read_file", { path: "src/a.ts" }), live, 1000);
    assert.deepEqual(result, {
      callId: "call_1",
      name: "read_file",
      output: "lines 1-2 of 2\n1\tone\n2\ttwo",
      isError: false,
    });
  });

  it("formats listings and search results, and says so when there is nothing", async () => {
    const host = new FakeToolHost({ files: { "a.ts": "const x = 1;", "b.ts": "let y = x;" } });
    assert.equal((await executeTool(host, call("list_dir", {}), live, 1000)).output, "a.ts\nb.ts");
    assert.equal(
      (await executeTool(host, call("search", { query: "x" }), live, 1000)).output,
      "a.ts:1: const x = 1;\nb.ts:1: let y = x;",
    );
    assert.equal(
      (await executeTool(host, call("search", { query: "zzz" }), live, 1000)).output,
      "(no matches)",
    );
  });

  it("validates model-written arguments before the host is touched", async () => {
    const host = new FakeToolHost({ canWrite: true, commands: ["x"] });
    const bad: [string, Record<string, unknown>][] = [
      ["read_file", {}],
      ["read_file", { path: 7 }],
      ["read_file", { path: "a", start_line: 0 }],
      ["read_file", { path: "a", extra: true }],
      ["search", { query: "" }],
      ["apply_edit", { path: "a", old_text: "x" }],
      ["run_command", { command: "x", args: "--flag" }],
      ["run_command", { command: "x", args: [1] }],
    ];
    for (const [name, input] of bad) {
      const result = await executeTool(host, call(name, input), live, 1000);
      assert.equal(result.isError, true, `${name} ${JSON.stringify(input)}`);
      assert.match(result.output, /^invalid-input: invalid arguments/u);
    }
    assert.deepEqual(host.calls, []);
  });

  it("answers arguments that never parsed, without running anything", async () => {
    const host = new FakeToolHost();
    const result = await executeTool(
      host,
      call("read_file", undefined, "the tool arguments were not valid JSON"),
      live,
      1000,
    );
    assert.deepEqual(
      [result.isError, result.output],
      [true, "invalid arguments: the tool arguments were not valid JSON"],
    );
    assert.deepEqual(host.calls, []);
  });

  it("refuses an unknown tool and a write tool that was not offered", async () => {
    const host = new FakeToolHost({ canWrite: false, commands: ["git commit"] });
    for (const name of ["delete_everything", "apply_edit", "run_command"]) {
      const result = await executeTool(
        host,
        call(name, { path: "a", old_text: "", new_text: "x", command: "git" }),
        live,
        1000,
      );
      assert.equal(result.isError, true);
      assert.match(result.output, /^not-allowed: unknown or unavailable tool/u);
    }
    assert.deepEqual(host.calls, []);
  });

  it("turns a refusal into an error result the model can read", async () => {
    const host = new FakeToolHost();
    const result = await executeTool(host, call("read_file", { path: "missing.ts" }), live, 1000);
    assert.deepEqual(
      [result.isError, result.output],
      [true, "not-found: no such file: missing.ts"],
    );
  });

  it("hides the message of an unexpected failure, which could hold a host path", async () => {
    const host = new FakeToolHost();
    host.readFile = () => Promise.reject(new Error("EACCES: /home/alice/private/notes"));
    const result = await executeTool(host, call("read_file", { path: "a" }), live, 1000);
    assert.deepEqual(
      [result.isError, result.output],
      [true, "failed: the tool could not complete"],
    );
  });

  it("redacts secrets and caps the output before it goes to the provider", async () => {
    const secret = `ab12${"Cd34".repeat(8)}`;
    const host = new FakeToolHost({ files: { ".env": `API_TOKEN=${secret}\n${"x".repeat(500)}` } });
    const result = await executeTool(host, call("read_file", { path: ".env" }), live, 120);
    assert.ok(!result.output.includes(secret));
    assert.ok(result.output.includes("[REDACTED:"));
    assert.ok(result.output.endsWith("\n[output truncated]"));
    assert.ok(result.output.length <= 120 + "\n[output truncated]".length);
  });

  it("lets an abort through instead of reporting it to the model", async () => {
    const controller = new AbortController();
    const host = new FakeToolHost();
    host.readFile = () => {
      controller.abort();
      return Promise.reject(new DOMException("aborted", "AbortError"));
    };
    await assert.rejects(
      executeTool(host, call("read_file", { path: "a" }), controller.signal, 1000),
      /aborted/u,
    );
    host.readFile = () => Promise.reject(new ToolError("failed", "x"));
    await assert.rejects(
      executeTool(host, call("read_file", { path: "a" }), controller.signal, 1000),
    );
  });
});

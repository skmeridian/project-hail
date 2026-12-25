import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { createDirectRunner } from "../../../src/runners/direct/runner.js";
import type { DirectRunnerOptions } from "../../../src/runners/direct/runner.js";
import {
  DEFAULT_TOOL_LOOP_LIMITS,
  RunTokenLimitError,
  TOOL_LOOP_GUIDE,
} from "../../../src/runners/direct/toolLoop.js";
import type { ToolLoopLimits } from "../../../src/runners/direct/toolLoop.js";
import { workspaceToolHostFactory } from "../../../src/runners/direct/workspaceToolHost.js";
import { FakeToolHost } from "./fakes.js";
import { at, FakeFetch, makeContext, makeRequest, resultBlock } from "./helpers.js";
import type { Scripted } from "./helpers.js";

const BASE = "http://localhost:8000/v1";
const usage = { prompt_tokens: 100, completion_tokens: 10 };

function options(
  host: FakeToolHost,
  overrides: Partial<DirectRunnerOptions> = {},
): DirectRunnerOptions {
  return {
    id: "local-fix",
    provider: { kind: "openai-compatible", baseUrl: BASE, stream: false },
    mode: "tool-loop",
    model: "example-model",
    toolHost: () => host,
    ...overrides,
  };
}

/** A chat-completions response in which the model asks for tools. */
function wants(...calls: [id: string, name: string, args: unknown][]): Scripted {
  return {
    json: {
      choices: [
        {
          message: {
            content: null,
            tool_calls: calls.map(([id, name, args]) => ({
              id,
              type: "function",
              function: { name, arguments: typeof args === "string" ? args : JSON.stringify(args) },
            })),
          },
          finish_reason: "tool_calls",
        },
      ],
      usage,
    },
  };
}

function says(content: string): Scripted {
  return { json: { choices: [{ message: { content }, finish_reason: "stop" }], usage } };
}

const roles = (body: unknown) =>
  (at(body, "messages") as { role: string }[]).map((message) => message.role);
const toolNames = (body: unknown) =>
  ((at(body, "tools") as { function: { name: string } }[] | undefined) ?? []).map(
    (tool) => tool.function.name,
  );

describe("tool loop: declaration", () => {
  it("offers both profiles at tool-policy and needs a tool host", () => {
    const runner = createDirectRunner(options(new FakeToolHost()));
    assert.deepEqual(runner.profiles, {
      "read-only": "tool-policy",
      "workspace-write": "tool-policy",
    });
    const { toolHost: _unused, ...without } = options(new FakeToolHost());
    void _unused;
    assert.throws(() => createDirectRunner(without), /needs a tool host/u);
    assert.throws(
      () => createDirectRunner(options(new FakeToolHost(), { toolLimits: { maxTurns: 0 } })),
      /maxTurns/u,
    );
  });

  it("has a default for every bound and lets none be turned off", () => {
    assert.equal(DEFAULT_TOOL_LOOP_LIMITS.maxTotalTokens, 1_000_000);
    for (const name of Object.keys(DEFAULT_TOOL_LOOP_LIMITS)) {
      for (const off of [0, -1, Number.POSITIVE_INFINITY, Number.NaN, 1.5]) {
        assert.throws(
          () => createDirectRunner(options(new FakeToolHost(), { toolLimits: { [name]: off } })),
          new RegExp(`${name} must be a positive integer`, "u"),
          `${name}=${String(off)}`,
        );
      }
    }
    assert.throws(
      () =>
        createDirectRunner(
          options(new FakeToolHost(), {
            toolLimits: { maxTotalTokens: undefined } as unknown as Partial<ToolLoopLimits>,
          }),
        ),
      /maxTotalTokens must be a positive integer/u,
    );
  });

  it("stops at the default token limit when none is configured", async () => {
    const host = new FakeToolHost({ files: { "a.ts": "x" } });
    const big = wants(["c1", "read_file", { path: "a.ts" }]);
    const fake = new FakeFetch([
      {
        json: {
          ...(big.json as object),
          usage: { prompt_tokens: 999_990, completion_tokens: 10, total_tokens: 1_000_000 },
        },
      },
      says("never requested"),
    ]);
    const runner = createDirectRunner(options(host));
    const error: unknown = await runner
      .run(makeRequest(), makeContext(fake).context)
      .catch((e: unknown) => e);
    assert.ok(error instanceof RunTokenLimitError);
    assert.equal(fake.calls.length, 1);
  });
});

describe("tool loop: a round trip", () => {
  it("runs the requested tools on the host and returns the model's final answer", async () => {
    const host = new FakeToolHost({ files: { "src/app.ts": "export const port = 8080;" } });
    const fake = new FakeFetch([
      wants(
        ["call_1", "read_file", { path: "src/app.ts" }],
        ["call_2", "search", { query: "port" }],
      ),
      says(`Port is fixed.\n${resultBlock()}`),
    ]);
    const { context, events } = makeContext(fake);
    const result = await createDirectRunner(options(host, { system: "You review code." })).run(
      makeRequest(),
      context,
    );

    assert.equal(result.finalMessage, `Port is fixed.\n${resultBlock()}`);
    assert.deepEqual(result.usage, { inputTokens: 200, outputTokens: 20, turns: 2 });
    assert.deepEqual(
      host.calls.map((call) => call.tool),
      ["readFile", "search"],
    );

    assert.equal(
      at(fake.calls[0]?.body, "messages", 0, "content"),
      `You review code.\n\n${TOOL_LOOP_GUIDE}`,
    );
    assert.deepEqual(toolNames(fake.calls[0]?.body), ["read_file", "list_dir", "search"]);
    assert.deepEqual(roles(fake.calls[1]?.body), ["system", "user", "assistant", "tool", "tool"]);
    assert.deepEqual(at(fake.calls[1]?.body, "messages", 3), {
      role: "tool",
      tool_call_id: "call_1",
      content: "lines 1-1 of 1\n1\texport const port = 8080;",
    });
    assert.deepEqual(
      events.map((event) => event.kind),
      ["init", "tool", "tool-result", "tool", "tool-result", "text", "usage", "final"],
    );
    assert.deepEqual(events[1], {
      kind: "tool",
      id: "call_1",
      name: "read_file",
      input: { path: "src/app.ts" },
    });
    assert.deepEqual(events[2], {
      kind: "tool-result",
      id: "call_1",
      ok: true,
      output: "lines 1-1 of 1\n1\texport const port = 8080;",
    });
  });

  it("works the same over the Anthropic Messages API, replaying the model's turn unchanged", async () => {
    const host = new FakeToolHost({ files: { "src/app.ts": "export const port = 8080;" } });
    const toolTurn = [
      { type: "thinking", thinking: "", signature: "sig-invented" },
      { type: "tool_use", id: "toolu_1", name: "read_file", input: { path: "src/app.ts" } },
      { type: "tool_use", id: "toolu_2", name: "read_file", input: { path: "missing.ts" } },
    ];
    const runner = createDirectRunner(
      options(host, { provider: { kind: "anthropic", stream: false } }),
    );
    const fake = new FakeFetch([
      {
        json: {
          content: toolTurn,
          stop_reason: "tool_use",
          usage: { input_tokens: 50, output_tokens: 5 },
        },
      },
      {
        json: {
          content: [{ type: "text", text: resultBlock() }],
          stop_reason: "end_turn",
          usage: { input_tokens: 90, output_tokens: 8 },
        },
      },
    ]);
    const result = await runner.run(makeRequest(), makeContext(fake).context);
    assert.equal(result.finalMessage, resultBlock());
    assert.deepEqual(result.usage, { inputTokens: 140, outputTokens: 13, turns: 2 });
    assert.equal(at(fake.calls[0]?.body, "system"), TOOL_LOOP_GUIDE);
    assert.equal(at(fake.calls[0]?.body, "tools", 0, "name"), "read_file");
    assert.deepEqual(at(fake.calls[1]?.body, "messages"), [
      { role: "user", content: makeRequest().prompt },
      { role: "assistant", content: toolTurn },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_1",
            content: "lines 1-1 of 1\n1\texport const port = 8080;",
          },
          {
            type: "tool_result",
            tool_use_id: "toolu_2",
            content: "not-found: no such file: missing.ts",
            is_error: true,
          },
        ],
      },
    ]);
  });
});

describe("tool loop: profiles", () => {
  it("never offers a write tool to a read-only run, and refuses one the model invents", async () => {
    const host = new FakeToolHost({ canWrite: false, commands: ["git commit"] });
    const fake = new FakeFetch([
      wants(
        ["call_1", "apply_edit", { path: "src/app.ts", old_text: "", new_text: "x" }],
        ["call_2", "run_command", { command: "git", args: ["commit"] }],
      ),
      says(resultBlock()),
    ]);
    await createDirectRunner(options(host)).run(
      makeRequest({ profile: "read-only" }),
      makeContext(fake).context,
    );
    assert.deepEqual(toolNames(fake.calls[0]?.body), ["read_file", "list_dir", "search"]);
    assert.deepEqual(host.calls, []);
    assert.match(String(at(fake.calls[1]?.body, "messages", 3, "content")), /^ERROR: not-allowed/u);
    assert.match(String(at(fake.calls[1]?.body, "messages", 4, "content")), /^ERROR: not-allowed/u);
  });

  it("offers the write tools to a workspace-write run and builds the host from the request", async () => {
    const seen: unknown[] = [];
    const host = new FakeToolHost({ canWrite: true, commands: ["git commit"] });
    const fake = new FakeFetch([
      wants(["call_1", "apply_edit", { path: "src/app.ts", old_text: "", new_text: "export {};" }]),
      wants(["call_2", "run_command", { command: "git", args: ["commit", "-m", "fix"] }]),
      says(resultBlock()),
    ]);
    const runner = createDirectRunner(
      options(host, {
        toolHost: (run) => {
          seen.push(run);
          return host;
        },
      }),
    );
    await runner.run(
      makeRequest({ profile: "workspace-write", cwd: "the-workspace" }),
      makeContext(fake).context,
    );
    assert.deepEqual(seen, [{ cwd: "the-workspace", profile: "workspace-write" }]);
    assert.deepEqual(toolNames(fake.calls[0]?.body), [
      "read_file",
      "list_dir",
      "search",
      "apply_edit",
      "run_command",
    ]);
    assert.equal(host.files.get("src/app.ts"), "export {};");
    assert.deepEqual(host.calls.at(-1), {
      tool: "runCommand",
      input: { command: "git", args: ["commit", "-m", "fix"] },
    });
  });
});

describe("tool loop: bounds", () => {
  it("ends after maxTurns requests: the last one tells the model to answer", async () => {
    const host = new FakeToolHost({ files: { "a.ts": "x" } });
    const fake = new FakeFetch([
      wants(["c1", "read_file", { path: "a.ts" }]),
      wants(["c2", "read_file", { path: "a.ts" }]),
      says(resultBlock()),
    ]);
    const result = await createDirectRunner(options(host, { toolLimits: { maxTurns: 3 } })).run(
      makeRequest(),
      makeContext(fake).context,
    );
    assert.equal(result.finalMessage, resultBlock());
    assert.equal(fake.calls.length, 3);
    const last = at(fake.calls[2]?.body, "messages") as { role: string; content: string }[];
    assert.equal(last.at(-1)?.role, "user");
    assert.match(last.at(-1)?.content ?? "", /tool budget for this run is used up/u);
    assert.ok(!JSON.stringify(at(fake.calls[1]?.body, "messages")).includes("tool budget"));
  });

  it("runs nothing more when the model still asks for tools on its last request", async () => {
    const host = new FakeToolHost({ files: { "a.ts": "x" } });
    const fake = new FakeFetch([
      wants(["c1", "read_file", { path: "a.ts" }]),
      wants(["c2", "read_file", { path: "a.ts" }]),
    ]);
    const { context, events } = makeContext(fake);
    const result = await createDirectRunner(options(host, { toolLimits: { maxTurns: 2 } })).run(
      makeRequest(),
      context,
    );
    assert.equal(result.finalMessage, "");
    assert.equal(fake.calls.length, 2);
    assert.equal(host.calls.length, 1);
    assert.equal(events.filter((event) => event.kind === "tool").length, 1);
  });

  it("stops at the token limit before sending another request, and still reports usage", async () => {
    const host = new FakeToolHost({ files: { "a.ts": "x" } });
    const fake = new FakeFetch([
      wants(["c1", "read_file", { path: "a.ts" }]),
      wants(["c2", "read_file", { path: "a.ts" }]),
    ]);
    const { context, events } = makeContext(fake);
    const runner = createDirectRunner(options(host, { toolLimits: { maxTotalTokens: 200 } }));
    const error: unknown = await runner.run(makeRequest(), context).catch((e: unknown) => e);
    assert.ok(error instanceof RunTokenLimitError);
    assert.deepEqual(runner.classify(error), {
      class: "failed",
      detail: "the run used 220 tokens, reaching its limit of 200",
    });
    assert.equal(fake.calls.length, 2);
    assert.deepEqual(events.at(-1), {
      kind: "usage",
      inputTokens: 200,
      outputTokens: 20,
      turns: 2,
    });
  });

  it("executes at most maxToolCallsPerTurn calls and still answers every call", async () => {
    const host = new FakeToolHost({ files: { "a.ts": "x" } });
    const fake = new FakeFetch([
      wants(
        ["c1", "read_file", { path: "a.ts" }],
        ["c2", "read_file", { path: "a.ts" }],
        ["c3", "read_file", { path: "a.ts" }],
      ),
      says(resultBlock()),
    ]);
    await createDirectRunner(options(host, { toolLimits: { maxToolCallsPerTurn: 2 } })).run(
      makeRequest(),
      makeContext(fake).context,
    );
    assert.equal(host.calls.length, 2);
    assert.deepEqual(roles(fake.calls[1]?.body).slice(-3), ["tool", "tool", "tool"]);
    assert.equal(
      at(fake.calls[1]?.body, "messages", 5, "content"),
      "ERROR: not run: at most 2 tool calls per turn",
    );
  });

  it("caps a tool result for the model and, more tightly, for the transcript", async () => {
    const host = new FakeToolHost({ files: { "big.txt": "y".repeat(5000) } });
    const fake = new FakeFetch([
      wants(["c1", "read_file", { path: "big.txt" }]),
      says(resultBlock()),
    ]);
    const { context, events } = makeContext(fake);
    await createDirectRunner(
      options(host, { toolLimits: { maxToolOutputChars: 300, maxEventOutputChars: 50 } }),
    ).run(makeRequest(), context);
    const sent = String(at(fake.calls[1]?.body, "messages", 3, "content"));
    assert.ok(sent.length < 340 && sent.endsWith("[output truncated]"));
    const logged = events.find((event) => event.kind === "tool-result");
    assert.equal(String(logged?.kind === "tool-result" ? logged.output : "").length, 50);
  });
});

describe("tool loop: weak models", () => {
  it("answers malformed tool arguments with an error instead of running or failing", async () => {
    const host = new FakeToolHost({ files: { "a.ts": "x" } });
    const fake = new FakeFetch([
      wants(["c1", "read_file", '{"path": ']),
      wants(["c2", "read_file", { path: "a.ts" }]),
      says(resultBlock()),
    ]);
    const result = await createDirectRunner(options(host)).run(
      makeRequest(),
      makeContext(fake).context,
    );
    assert.equal(result.finalMessage, resultBlock());
    assert.equal(host.calls.length, 1);
    assert.equal(
      at(fake.calls[1]?.body, "messages", 3, "content"),
      "ERROR: invalid arguments: the tool arguments were not valid JSON",
    );
    assert.equal(
      at(fake.calls[1]?.body, "messages", 2, "tool_calls", 0, "function", "arguments"),
      "{}",
    );
  });

  it("repairs a missing result block once, keeping the tool definitions but running no tool", async () => {
    const host = new FakeToolHost({ files: { "a.ts": "x" } });
    const fake = new FakeFetch([
      wants(["c1", "read_file", { path: "a.ts" }]),
      says("It is fine."),
      wants(["c2", "read_file", { path: "a.ts" }]),
    ]);
    const result = await createDirectRunner(options(host)).run(
      makeRequest(),
      makeContext(fake).context,
    );
    assert.equal(result.finalMessage, "It is fine.");
    assert.equal(fake.calls.length, 3);
    assert.equal(host.calls.length, 1);
    assert.deepEqual(toolNames(fake.calls[2]?.body), ["read_file", "list_dir", "search"]);
    assert.match(String(at(fake.calls[2]?.body, "messages", 5, "content")), /could not be used/u);
  });

  it("still works in single-shot mode for a model with no tool calling: no tools are sent", async () => {
    const fake = new FakeFetch([says(resultBlock())]);
    const { toolHost: _unused, ...single } = options(new FakeToolHost(), { mode: "single-shot" });
    void _unused;
    await createDirectRunner(single).run(makeRequest(), makeContext(fake).context);
    assert.equal(at(fake.calls[0]?.body, "tools"), undefined);
    assert.equal(at(fake.calls[0]?.body, "messages", 0, "role"), "user");
  });
});

describe("tool loop: against a real workspace", () => {
  it("serves reads inside the workspace and turns every escape attempt into an error result", async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "hail-toolloop-"));
    try {
      const repo = path.join(base, "repo");
      await fs.mkdir(path.join(repo, ".git"), { recursive: true });
      await fs.writeFile(path.join(repo, "notes.txt"), "inside\n");
      await fs.writeFile(path.join(repo, ".git", "config"), "[remote]\n");
      await fs.writeFile(path.join(base, "outside.txt"), "outside\n");
      const fake = new FakeFetch([
        wants(
          ["c1", "read_file", { path: "notes.txt" }],
          ["c2", "read_file", { path: "../outside.txt" }],
          ["c3", "read_file", { path: path.join(base, "outside.txt") }],
          ["c4", "read_file", { path: ".git/config" }],
          [
            "c5",
            "apply_edit",
            { path: "../outside.txt", old_text: "outside", new_text: "changed" },
          ],
        ),
        says(resultBlock()),
      ]);
      const runner = createDirectRunner({
        id: "local-review",
        provider: { kind: "openai-compatible", baseUrl: BASE, stream: false },
        mode: "tool-loop",
        model: "example-model",
        toolHost: workspaceToolHostFactory(),
      });
      await runner.run(makeRequest({ cwd: repo, profile: "read-only" }), makeContext(fake).context);
      const results = (at(fake.calls[1]?.body, "messages") as { role: string; content: string }[])
        .filter((message) => message.role === "tool")
        .map((message) => message.content);
      assert.equal(results[0], "lines 1-1 of 1\n1\tinside");
      assert.match(results[1] ?? "", /^ERROR: outside-workspace/u);
      assert.match(results[2] ?? "", /^ERROR: outside-workspace/u);
      assert.match(results[3] ?? "", /^ERROR: forbidden-path/u);
      assert.match(results[4] ?? "", /^ERROR: not-allowed/u);
      assert.ok(!results.join("\n").includes(base));
      assert.equal(await fs.readFile(path.join(base, "outside.txt"), "utf8"), "outside\n");
    } finally {
      await fs.rm(base, { recursive: true, force: true });
    }
  });
});

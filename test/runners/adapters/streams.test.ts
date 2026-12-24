/**
 * Recorded-output tests. Every transcript here is invented; only the event
 * shapes follow what each CLI documents.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { FailureClass } from "../../../src/runners/types.js";
import { bundled, exit, replay, RESULT_BLOCK } from "./support.js";

const kinds = (events: readonly { kind: string }[]): string[] => events.map((e) => e.kind);

describe("claude-code output", () => {
  const runner = bundled("claude-code");
  const answer = `No blocking findings.\n\n${RESULT_BLOCK}`;
  const transcript = [
    { type: "system", subtype: "init", model: "example-model", tools: ["Read", "Grep", "Glob"] },
    {
      type: "assistant",
      message: {
        content: [
          { type: "thinking", thinking: "Start with the changed file." },
          { type: "text", text: "Reading the change." },
          { type: "tool_use", id: "tool-1", name: "Read", input: { file_path: "src/widget.ts" } },
        ],
      },
    },
    {
      type: "user",
      message: {
        content: [
          { type: "tool_result", tool_use_id: "tool-1", content: "export const size = 3;" },
        ],
      },
    },
    { type: "assistant", message: { content: [{ type: "text", text: answer }] } },
    {
      type: "result",
      subtype: "success",
      is_error: false,
      result: answer,
      num_turns: 2,
      total_cost_usd: 0.0123,
      usage: { input_tokens: 1500, output_tokens: 220, cache_read_input_tokens: 900 },
    },
  ];

  it("parses a review run into events, usage and the final answer", () => {
    const run = replay(runner, transcript);
    assert.deepEqual(kinds(run.events), [
      "init",
      "thinking",
      "text",
      "tool",
      "tool-result",
      "text",
      "usage",
      "final",
    ]);
    assert.deepEqual(run.events[0], { kind: "init", model: "example-model" });
    assert.deepEqual(run.events[4], {
      kind: "tool-result",
      id: "tool-1",
      ok: true,
      output: "export const size = 3;",
    });
    assert.deepEqual(run.events[6], {
      kind: "usage",
      inputTokens: 1500,
      outputTokens: 220,
      cachedInputTokens: 900,
      costUsd: 0.0123,
      turns: 2,
    });
    assert.equal(run.finalMessage, answer);
  });

  it("falls back to the streamed text when the run was cut off before its result event", () => {
    const run = replay(runner, transcript.slice(0, 4));
    assert.equal(run.finalMessage, `Reading the change.${answer}`);
  });

  it("gives no final answer for an errored result", () => {
    const failed = { type: "result", subtype: "error", is_error: true, result: "Not logged in" };
    const run = replay(runner, [transcript[0], failed]);
    assert.equal(run.finalMessage, "");
    assert.deepEqual(run.events.at(-1), { kind: "final", text: "Not logged in", isError: true });
  });

  const failures: [string, string, FailureClass][] = [
    ["session limit", "You've hit your session limit. It resets later today.", "usage-exhausted"],
    ["weekly limit", "You have reached your weekly usage limit.", "usage-exhausted"],
    ["credits", "Your credit balance is too low to run this request.", "usage-exhausted"],
    ["signed out", "Not logged in. Please run /login.", "auth"],
    ["bad key", "Invalid API key.", "auth"],
    ["old client", "This client needs an update before it can continue.", "outdated"],
    ["busy", "The service is overloaded. Try again shortly.", "capacity"],
    ["ordinary", "The tool call was rejected.", "failed"],
  ];
  for (const [name, message, expected] of failures) {
    it(`classifies a failed result: ${name}`, () => {
      const stdout = JSON.stringify({ type: "result", is_error: true, result: message });
      assert.equal(runner.classify(exit({ stdout })).class, expected);
      assert.equal(runner.classify(exit({ stderr: message })).class, expected);
    });
  }

  it("does not classify from what the model wrote in a review", () => {
    const prose = {
      type: "assistant",
      message: { content: [{ type: "text", text: "This path prints 'usage limit reached'." }] },
    };
    assert.equal(runner.classify(exit({ stdout: JSON.stringify(prose) })).class, "failed");
  });
});

describe("codex output", () => {
  const runner = bundled("codex");
  const answer = `One finding.\n\n${RESULT_BLOCK}`;
  const transcript = [
    { type: "thread.started", thread_id: "thread-1" },
    { type: "turn.started" },
    { type: "item.completed", item: { id: "item-0", type: "reasoning", text: "Check the loop." } },
    {
      type: "item.started",
      item: {
        id: "item-1",
        type: "command_execution",
        command: "git diff --stat",
        status: "in_progress",
      },
    },
    {
      type: "item.completed",
      item: {
        id: "item-1",
        type: "command_execution",
        command: "git diff --stat",
        aggregated_output: " src/widget.ts | 4 ++--",
        exit_code: 0,
        status: "completed",
      },
    },
    {
      type: "item.completed",
      item: { id: "item-2", type: "agent_message", text: "Looking closer." },
    },
    { type: "item.completed", item: { id: "item-3", type: "agent_message", text: answer } },
    {
      type: "turn.completed",
      usage: { input_tokens: 2400, cached_input_tokens: 1200, output_tokens: 310 },
    },
  ];

  it("parses a run into events and usage", () => {
    const run = replay(runner, transcript);
    assert.deepEqual(kinds(run.events), [
      "init",
      "thinking",
      "tool",
      "tool-result",
      "text",
      "text",
      "usage",
      "final",
    ]);
    assert.deepEqual(run.events[2], {
      kind: "tool",
      name: "command_execution",
      id: "item-1",
      input: "git diff --stat",
    });
    assert.deepEqual(run.events[6], {
      kind: "usage",
      inputTokens: 2400,
      outputTokens: 310,
      cachedInputTokens: 1200,
    });
  });

  it("prefers the last-message file and falls back to the last agent message", () => {
    const fromFile = replay(runner, transcript, { "last-message.txt": `${answer}\n` });
    assert.equal(fromFile.finalMessage, answer);
    assert.equal(replay(runner, transcript).finalMessage, answer);
    assert.equal(replay(runner, transcript.slice(0, 5)).finalMessage, "");
  });

  const failures: [string, string, FailureClass][] = [
    ["usage window", "You've hit your usage limit. Try again later.", "usage-exhausted"],
    ["quota", "You exceeded your current quota, please check your plan.", "usage-exhausted"],
    ["signed out", "Not logged in. Run codex login first.", "auth"],
    ["rejected", "unexpected status 401 Unauthorized", "auth"],
    ["old client", "This model requires a newer version of the client.", "outdated"],
    ["throttled", "exceeded retry limit, last status: 429 Too Many Requests", "capacity"],
    ["dropped", "stream disconnected before completion", "capacity"],
    ["ordinary", "the patch did not apply", "failed"],
  ];
  for (const [name, message, expected] of failures) {
    it(`classifies a failed turn: ${name}`, () => {
      const turnFailed = JSON.stringify({ type: "turn.failed", error: { message } });
      assert.equal(runner.classify(exit({ stdout: turnFailed })).class, expected);
      const errorEvent = JSON.stringify({ type: "error", message });
      assert.equal(runner.classify(exit({ stdout: errorEvent })).class, expected);
      assert.equal(runner.classify(exit({ stderr: `ERROR: ${message}` })).class, expected);
    });
  }

  it("does not classify from an agent message", () => {
    const prose = {
      type: "item.completed",
      item: { type: "agent_message", text: "The handler logs 'rate limit' and retries." },
    };
    assert.equal(runner.classify(exit({ stdout: JSON.stringify(prose) })).class, "failed");
  });
});

describe("gemini output", () => {
  const runner = bundled("gemini");
  const transcript = [
    { type: "init", session_id: "session-1", model: "example-model" },
    { type: "message", role: "user", content: "Review the quoted diff." },
    { type: "message", role: "assistant", content: "Checking the diff. ", delta: true },
    {
      type: "tool_use",
      tool_name: "read_file",
      tool_id: "call-1",
      parameters: { path: "src/widget.ts" },
    },
    { type: "tool_result", tool_id: "call-1", status: "success", output: "export const size = 3;" },
    { type: "message", role: "assistant", content: "No findings.\n\n", delta: true },
    { type: "message", role: "assistant", content: RESULT_BLOCK, delta: true },
    {
      type: "result",
      status: "success",
      stats: { input_tokens: 800, output_tokens: 90, cached: 100 },
    },
  ];

  it("joins the streamed message chunks into the final answer", () => {
    const run = replay(runner, transcript);
    assert.deepEqual(kinds(run.events), [
      "init",
      "text",
      "tool",
      "tool-result",
      "text",
      "text",
      "usage",
      "final",
    ]);
    assert.equal(run.finalMessage, `Checking the diff. No findings.\n\n${RESULT_BLOCK}`);
    assert.deepEqual(run.events[6], {
      kind: "usage",
      inputTokens: 800,
      outputTokens: 90,
      cachedInputTokens: 100,
    });
  });

  const failures: [string, string, FailureClass][] = [
    ["daily quota", "You have exhausted your daily quota on this model.", "usage-exhausted"],
    ["bad key", "API key not valid. Please pass a valid API key.", "auth"],
    ["signed out", "Request had invalid credentials: UNAUTHENTICATED", "auth"],
    ["throttled", "status: RESOURCE_EXHAUSTED", "capacity"],
    ["busy", "The model is overloaded. Please try again later.", "capacity"],
    ["ordinary", "Turn limit exceeded.", "failed"],
  ];
  for (const [name, message, expected] of failures) {
    it(`classifies a failure: ${name}`, () => {
      const result = JSON.stringify({ type: "result", status: "error", error: { message } });
      assert.equal(runner.classify(exit({ stdout: result })).class, expected);
      const errorEvent = JSON.stringify({ type: "error", message });
      assert.equal(runner.classify(exit({ stdout: errorEvent })).class, expected);
    });
  }
});

describe("opencode output", () => {
  const runner = bundled("opencode");
  const transcript = [
    { type: "step_start", part: { type: "step-start" } },
    {
      type: "tool_use",
      part: {
        callID: "call-1",
        tool: "read",
        state: {
          status: "completed",
          input: { filePath: "src/widget.ts" },
          output: "export const size = 3;",
        },
      },
    },
    { type: "text", part: { type: "text", text: `Looks right.\n\n${RESULT_BLOCK}` } },
    {
      type: "step_finish",
      part: { cost: 0, tokens: { input: 640, output: 75, cache: { read: 0, write: 0 } } },
    },
  ];

  it("parses a run and reports a zero cost as reported, not missing", () => {
    const run = replay(runner, transcript);
    assert.deepEqual(kinds(run.events), ["tool", "tool-result", "text", "usage"]);
    assert.deepEqual(run.events.at(-1), {
      kind: "usage",
      inputTokens: 640,
      outputTokens: 75,
      cachedInputTokens: 0,
      costUsd: 0,
    });
    assert.equal(run.finalMessage, `Looks right.\n\n${RESULT_BLOCK}`);
  });

  const failures: [string, string, FailureClass][] = [
    ["status 401", "Request failed with status code 401", "auth"],
    ["status 402", "Request failed with status 402", "usage-exhausted"],
    ["status 429", "provider returned status: 429", "capacity"],
    ["status 500", "Request failed with status code 500", "failed"],
    ["no credits", "Insufficient credits for this request.", "usage-exhausted"],
    ["endpoint down", "connect ECONNREFUSED 127.0.0.1:11434", "capacity"],
    ["model not loaded", "model 'example-model' not found, try pulling it first", "capacity"],
  ];
  for (const [name, message, expected] of failures) {
    it(`classifies a failure: ${name}`, () => {
      const event = JSON.stringify({
        type: "error",
        error: { name: "APIError", data: { message } },
      });
      assert.equal(runner.classify(exit({ stdout: event })).class, expected);
    });
  }
});

describe("aider output", () => {
  const runner = bundled("aider");

  it("uses the whole of stdout as the answer", () => {
    const lines = [
      "Model: example-model",
      "",
      "The change is fine.",
      "",
      ...RESULT_BLOCK.split("\n"),
    ];
    const run = replay(runner, lines);
    assert.equal(run.events.length, lines.length);
    assert.ok(run.finalMessage.startsWith("Model: example-model"));
    assert.ok(run.finalMessage.endsWith(RESULT_BLOCK));
  });

  const failures: [string, string, FailureClass][] = [
    ["quota", "litellm.RateLimitError: You exceeded your current quota", "usage-exhausted"],
    ["bad key", "litellm.AuthenticationError: the key was rejected", "auth"],
    ["throttled", "litellm.RateLimitError: slow down", "capacity"],
    ["endpoint down", "litellm.APIConnectionError: Connection refused", "capacity"],
    ["ordinary", "Unable to apply the edit to src/widget.ts", "failed"],
  ];
  for (const [name, message, expected] of failures) {
    it(`classifies a failure: ${name}`, () => {
      assert.equal(runner.classify(exit({ stdout: `${message}\r\n` })).class, expected);
    });
  }
});

/**
 * Recorded-output tests. Every transcript here is invented. The event shapes
 * of claude-code and codex are those seen in live sessions (2.1.358 and
 * 0.180.0); the others follow what each CLI documents.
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
      usage: {
        input_tokens: 4,
        output_tokens: 220,
        cache_creation_input_tokens: 596,
        cache_read_input_tokens: 900,
      },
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

  it("reads a run with the events a live session adds, and a refused command", () => {
    const refused = "Permission to use Bash with command npm test has been denied.";
    const run = replay(runner, [
      transcript[0],
      { type: "rate_limit_event", rate_limit_info: { status: "allowed", resetsAt: 1780000000 } },
      { type: "system", subtype: "thinking_tokens" },
      {
        type: "assistant",
        message: {
          content: [
            { type: "tool_use", id: "tool-2", name: "Bash", input: { command: "npm test" } },
          ],
        },
      },
      { type: "system", subtype: "permission_denied", tool_name: "Bash" },
      {
        type: "user",
        message: {
          content: [
            { type: "tool_result", tool_use_id: "tool-2", is_error: true, content: refused },
          ],
        },
      },
      ...transcript.slice(3),
    ]);
    assert.deepEqual(
      run.events.filter((event) => event.kind === "tool-result"),
      [{ kind: "tool-result", id: "tool-2", ok: false, output: refused }],
    );
    assert.equal(run.finalMessage, answer);
  });

  it("names an unknown model as the reason, without pausing the runner", () => {
    const result = "There's an issue with the selected model (example-model). It may not exist.";
    const stdout = JSON.stringify({ type: "result", is_error: true, result });
    assert.deepEqual(runner.classify(exit({ stdout })), {
      class: "failed",
      detail: "There's an issue with the selected model",
    });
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
    // The wording of the CLI's error reference for non-interactive runs, 2026-12-25.
    [
      "revoked, by hand",
      "Failed to authenticate: OAuth token revoked. Please log in again or contact your administrator.",
      "auth",
    ],
    [
      "revoked, by token",
      "Failed to authenticate: OAuth token revoked. Set CLAUDE_CODE_OAUTH_TOKEN to a new token.",
      "auth",
    ],
    [
      "expired token",
      "Failed to authenticate. API Error: 401 OAuth access token has expired",
      "auth",
    ],
    [
      "expired session",
      "Failed to authenticate: OAuth session expired and could not be refreshed",
      "auth",
    ],
    ["time limit", "Failed to authenticate: this login reached its time limit", "auth"],
    ["login expired", "Failed to authenticate: your claude.ai login expired", "auth"],
    ["short form", "Login expired · Please run /login", "auth"],
    ["rejected", "API Error: 401 Invalid authentication credentials", "auth"],
    ["older wording", "Your account does not have access to Claude. Please login again.", "auth"],
    [
      "renewed by another run",
      "Failed to refresh OAuth token: another Claude Code process is refreshing it or exited mid-refresh",
      "capacity",
    ],
    ["no network", "Failed to authenticate: the network is unreachable", "failed"],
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

  it("does not classify a phrase that is only quoted inside an error line", () => {
    for (const message of [
      "The retry path prints 'usage limit reached' and exits.",
      "Tool output said: You've hit your usage limit.",
      "grep: 3 lines mention 'not logged in'",
      "The handler logs that the service is overloaded.",
      "The test expects 'Failed to authenticate: OAuth token revoked'.",
      "Login expired is never handled in src/session.ts.",
      "- Failed to authenticate: OAuth session expired and could not be refreshed",
    ]) {
      const stdout = JSON.stringify({ type: "result", is_error: true, result: message });
      assert.equal(runner.classify(exit({ stdout })).class, "failed", message);
      assert.equal(runner.classify(exit({ stderr: message })).class, "failed", message);
    }
  });

  it("never opens a breaker for a run the host killed", () => {
    for (const message of ["You've hit your usage limit.", "Not logged in.", "Invalid API key."]) {
      for (const killed of [{ timedOut: true }, { idleKilled: true }]) {
        assert.deepEqual(
          runner.classify(exit({ stderr: message, exitCode: null, ...killed })),
          { class: "failed" },
          message,
        );
      }
    }
    // A transient class is still read: retrying a killed run costs nothing a breaker would save.
    const busy = exit({ stderr: "The service is overloaded.", exitCode: null, timedOut: true });
    assert.equal(runner.classify(busy).class, "capacity");
  });

  it("emits a final event the host can arm its post-final timer from", () => {
    const run = replay(runner, transcript);
    assert.equal(run.events.filter((event) => event.kind === "final").length, 1);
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
    assert.deepEqual(run.events[3], {
      kind: "tool-result",
      id: "item-1",
      ok: true,
      exitCode: 0,
      output: " src/widget.ts | 4 ++--",
    });
    assert.deepEqual(run.events[6], {
      kind: "usage",
      inputTokens: 2400,
      outputTokens: 310,
      cachedInputTokens: 1200,
    });
  });

  it("says how a command, a change of files and a tool without details ended", () => {
    const completed = (item: object) => ({ type: "item.completed", item });
    const command = { id: "item-5", type: "command_execution", aggregated_output: "" };
    const files = { id: "item-6", type: "file_change", changes: [{ path: "a", kind: "add" }] };
    const wrapper = { id: "item-7", type: "tool_call", tool: "exec" };
    const run = replay(runner, [
      completed({ ...command, exit_code: 1, status: "failed" }),
      completed({ ...command, exit_code: -1, status: "declined" }),
      completed({ ...files, status: "completed" }),
      completed({ ...files, status: "failed" }),
      { type: "item.started", item: wrapper },
      completed(wrapper),
    ]);
    const change = { kind: "tool", id: "item-6", name: "file_change", input: files.changes };
    assert.deepEqual(run.events.slice(0, 8), [
      { kind: "tool-result", id: "item-5", ok: false, exitCode: 1, output: "" },
      { kind: "tool-result", id: "item-5", ok: false, exitCode: -1, output: "" },
      change,
      { kind: "tool-result", id: "item-6", ok: true },
      change,
      { kind: "tool-result", id: "item-6", ok: false },
      { kind: "tool", id: "item-7", name: "exec" },
      { kind: "tool-result", id: "item-7", name: "exec" },
    ]);
  });

  it("says what an MCP server was asked and how it ended, and what was searched for", () => {
    const started = (item: object) => ({ type: "item.started", item });
    const completed = (item: object) => ({ type: "item.completed", item });
    const asked = { server: "widgets", tool: "find", arguments: { part: 7 } };
    const call = { id: "item-5", type: "mcp_tool_call", ...asked, result: null, error: null };
    const content = [{ type: "text", text: "found" }];
    const search = { id: "item-6", type: "web_search", call_id: "search-1" };
    const action = { type: "search", query: "widget" };
    const run = replay(runner, [
      started({ ...call, status: "in_progress" }),
      { type: "item.updated", item: { ...call, progress: "half", status: "in_progress" } },
      completed({ ...call, result: { content, structured_content: null }, status: "completed" }),
      completed({ ...call, error: { message: "no answer" }, status: "failed" }),
      started({ ...search, query: "", action: { type: "other" } }),
      completed({ ...search, query: "widget", action }),
    ]);
    assert.deepEqual(run.events.slice(0, 5), [
      { kind: "tool", id: "item-5", name: "mcp_tool_call", input: asked },
      { kind: "tool-result", id: "item-5", ok: true, output: content },
      { kind: "tool-result", id: "item-5", ok: false, output: "no answer" },
      { kind: "tool", id: "item-6", name: "web_search" },
      {
        kind: "tool-result",
        id: "item-6",
        name: "web_search",
        output: { query: "widget", action },
      },
    ]);
  });

  it("reads a run with the items a live session adds", () => {
    const warning = { id: "item-8", type: "error", message: "Widget notice.", severity: "warning" };
    const call = { id: "item-9", type: "tool_call", tool: "exec" };
    const run = replay(runner, [
      ...transcript.slice(0, 3),
      { type: "item.completed", item: warning },
      { type: "item.started", item: call },
      { type: "item.completed", item: call },
      ...transcript.slice(3),
    ]);
    assert.equal(run.finalMessage, answer);
    assert.ok(!kinds(run.events).includes("error"));
  });

  it("names an unknown model as the reason, without pausing the runner", () => {
    const message =
      "The 'example-model' model is not supported when using Codex with this account.";
    const stdout = JSON.stringify({ type: "turn.failed", error: { message } });
    assert.deepEqual(runner.classify(exit({ stdout })), {
      class: "failed",
      detail: "The 'example-model' model is not supported",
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
    // The renewal errors of the CLI's published source, 2026-12-25.
    [
      "renewal expired",
      "Your access token could not be refreshed because your refresh token has expired. Please log out and sign in again.",
      "auth",
    ],
    [
      "renewal used twice",
      "Your access token could not be refreshed because your refresh token was already used. Please log out and sign in again.",
      "auth",
    ],
    [
      "renewal revoked",
      "Your access token could not be refreshed because your refresh token was revoked. Please log out and sign in again.",
      "auth",
    ],
    [
      "renewal refused",
      "Your access token could not be refreshed. Please log out and sign in again.",
      "auth",
    ],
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

  it("does not classify a quoted phrase, nor a killed run", () => {
    for (const quoted of [
      "patch failed: the test expects 'You've hit your usage limit'",
      "patch failed: the test expects 'Your access token could not be refreshed'",
    ]) {
      const turnFailed = JSON.stringify({ type: "turn.failed", error: { message: quoted } });
      assert.equal(runner.classify(exit({ stdout: turnFailed })).class, "failed", quoted);
    }
    const killed = exit({ stderr: "ERROR: You've hit your usage limit.", idleKilled: true });
    assert.deepEqual(runner.classify(killed), { class: "failed" });
  });

  it("emits a final event when the turn completes", () => {
    const run = replay(runner, transcript);
    assert.deepEqual(run.events.at(-1), { kind: "final" });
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

  it("does not classify a quoted phrase, nor a killed run", () => {
    const quoted = JSON.stringify({
      type: "error",
      message: "The test asserts on the text 'API key not valid'.",
    });
    assert.equal(runner.classify(exit({ stdout: quoted })).class, "failed");
    const real = JSON.stringify({ type: "error", message: "API key not valid." });
    assert.deepEqual(runner.classify(exit({ stdout: real, timedOut: true })), { class: "failed" });
  });

  it("emits a final event with the result", () => {
    const run = replay(runner, transcript);
    assert.deepEqual(run.events.at(-1), { kind: "final" });
  });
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
      part: {
        reason: "stop",
        cost: 0,
        tokens: { input: 640, output: 75, cache: { read: 0, write: 0 } },
      },
    },
  ];

  it("parses a run and reports a zero cost as reported, not missing", () => {
    const run = replay(runner, transcript);
    assert.deepEqual(kinds(run.events), ["tool", "tool-result", "text", "usage", "final"]);
    assert.deepEqual(run.events.at(-2), {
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

  it("emits a final event for the step that stops, not for one that ends in tool calls", () => {
    const toolStep = { type: "step_finish", part: { reason: "tool-calls", tokens: { input: 1 } } };
    const midRun = replay(runner, [toolStep]);
    assert.deepEqual(kinds(midRun.events), ["usage"]);
    assert.deepEqual(replay(runner, transcript).events.at(-1), { kind: "final" });
  });

  it("does not classify a quoted status or a killed run as a breaker class", () => {
    const quoted = JSON.stringify({
      type: "error",
      error: { data: { message: "The fixture replays a 'status code 401' response." } },
    });
    assert.equal(runner.classify(exit({ stdout: quoted })).class, "failed");
    const real = JSON.stringify({
      type: "error",
      error: { data: { message: "Request failed with status code 401" } },
    });
    assert.deepEqual(runner.classify(exit({ stdout: real, idleKilled: true })), {
      class: "failed",
    });
  });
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
    assert.ok(run.finalMessage.startsWith("Model: example-model"));
    assert.ok(run.finalMessage.endsWith(RESULT_BLOCK));
    // No line of the output marks the answer, so the one final event comes at exit.
    assert.equal(run.events.length, lines.length + 1);
    assert.deepEqual(
      kinds(run.events.slice(0, -1)),
      lines.map(() => "text"),
    );
    assert.deepEqual(run.events.at(-1), { kind: "final", text: run.finalMessage });
  });

  it("emits no final event when there was no answer", () => {
    assert.deepEqual(replay(runner, []).events, []);
  });

  it("classifies from stderr only: stdout is the model's prose", () => {
    for (const message of [
      "litellm.RateLimitError: You exceeded your current quota",
      "litellm.AuthenticationError: the key was rejected",
    ]) {
      assert.deepEqual(runner.classify(exit({ stdout: `${message}\r\n` })), { class: "failed" });
    }
    const quoted = "warning: the diff adds a handler for litellm.AuthenticationError";
    assert.equal(runner.classify(exit({ stderr: quoted })).class, "failed");
    const killed = exit({ stderr: "litellm.AuthenticationError: rejected", timedOut: true });
    assert.deepEqual(runner.classify(killed), { class: "failed" });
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
      assert.equal(runner.classify(exit({ stderr: `${message}\r\n` })).class, expected);
    });
  }
});

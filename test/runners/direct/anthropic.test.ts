import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  createAnthropicClient,
  DEFAULT_ANTHROPIC_MAX_TOKENS,
  DEFAULT_ANTHROPIC_VERSION,
} from "../../../src/runners/direct/anthropic.js";
import type { AnthropicOptions } from "../../../src/runners/direct/anthropic.js";
import {
  classifyDirectError,
  ProviderApiError,
  ProviderConnectionError,
  ProviderProtocolError,
} from "../../../src/runners/direct/errors.js";
import type { ModelRequest, ProviderIo } from "../../../src/runners/direct/types.js";
import { at, FakeFetch, namedEvents } from "./helpers.js";
import type { Scripted } from "./helpers.js";

const BASE = "https://api.example.com";
const MODEL = "example-model";

const request: ModelRequest = {
  model: MODEL,
  turns: [{ role: "user", text: "Hello" }],
  tools: [],
};

const tool = {
  name: "read_file",
  description: "Read a file.",
  parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
};

function setup(script: readonly Scripted[], options: Partial<AnthropicOptions> = {}) {
  const fake = new FakeFetch(script);
  const client = createAnthropicClient({ baseUrl: BASE, ...options });
  const text: string[] = [];
  const thinking: string[] = [];
  const io: ProviderIo = {
    fetch: fake.fetch,
    signal: new AbortController().signal,
    now: () => new Date("2026-03-01T00:00:00.000Z"),
    apiKey: "test-key-value",
    onText: (piece) => text.push(piece),
    onThinking: (piece) => thinking.push(piece),
  };
  return { fake, client, io, text, thinking };
}

function start(usage: unknown = { input_tokens: 25, output_tokens: 1 }) {
  return {
    type: "message_start",
    message: {
      id: "msg_invented",
      type: "message",
      role: "assistant",
      content: [],
      model: "served-model",
      stop_reason: null,
      usage,
    },
  };
}
const blockStart = (index: number, content_block: unknown) => ({
  type: "content_block_start",
  index,
  content_block,
});
const blockDelta = (index: number, delta: unknown) => ({
  type: "content_block_delta",
  index,
  delta,
});
const blockStop = (index: number) => ({ type: "content_block_stop", index });
const messageDelta = (stop_reason: string, usage: unknown = { output_tokens: 15 }) => ({
  type: "message_delta",
  delta: { stop_reason, stop_sequence: null },
  usage,
});
const messageStop = { type: "message_stop" };

describe("Anthropic client: request", () => {
  it("sends the documented headers and a body with no sampling parameters", async () => {
    const { fake, client, io } = setup(
      [{ json: { content: [{ type: "text", text: "Hi" }], stop_reason: "end_turn", usage: {} } }],
      { stream: false },
    );
    await client.complete({ ...request, system: "Be brief." }, io);
    const call = fake.calls[0];
    assert.equal(call?.url, `${BASE}/v1/messages`);
    assert.equal(call.headers["x-api-key"], "test-key-value");
    assert.equal(call.headers["anthropic-version"], DEFAULT_ANTHROPIC_VERSION);
    assert.equal(call.headers["authorization"], undefined);
    assert.deepEqual(call.body, {
      model: MODEL,
      max_tokens: DEFAULT_ANTHROPIC_MAX_TOKENS,
      messages: [{ role: "user", content: "Hello" }],
      stream: false,
      system: "Be brief.",
    });
  });

  it("sends tools, limits, effort and version as configured, and protects core fields from extra ones", async () => {
    const { fake, client, io } = setup([{ json: { content: [], stop_reason: "end_turn" } }], {
      stream: false,
      apiVersion: "2023-06-01",
      sendEffort: true,
      extraBody: { metadata: { user_id: "octo" }, max_tokens: 1, system: "ignored" },
    });
    await client.complete({ ...request, tools: [tool], maxOutputTokens: 900, effort: "high" }, io);
    const call = fake.calls[0];
    assert.equal(call?.headers["anthropic-version"], "2023-06-01");
    assert.equal(at(call?.body, "max_tokens"), 900);
    assert.equal(at(call?.body, "system"), undefined);
    assert.deepEqual(at(call?.body, "metadata"), { user_id: "octo" });
    assert.deepEqual(at(call?.body, "output_config"), { effort: "high" });
    assert.deepEqual(at(call?.body, "tools"), [
      { name: "read_file", description: "Read a file.", input_schema: tool.parameters },
    ]);
    assert.equal(at(call?.body, "tool_choice"), undefined);
  });

  it("replays an assistant turn exactly as received and sends every tool result in one user message", async () => {
    const received = [
      { type: "thinking", thinking: "", signature: "sig-invented" },
      { type: "text", text: "Reading." },
      { type: "tool_use", id: "toolu_a", name: "read_file", input: { path: "src/a.ts" } },
      { type: "tool_use", id: "toolu_b", name: "read_file", input: { path: "missing.ts" } },
    ];
    const { fake, client, io } = setup([{ json: { content: [], stop_reason: "end_turn" } }], {
      stream: false,
    });
    await client.complete(
      {
        ...request,
        tools: [tool],
        turns: [
          { role: "user", text: "Hello" },
          { role: "assistant", text: "Reading.", toolCalls: [], replay: received },
          {
            role: "tool",
            results: [
              { callId: "toolu_a", name: "read_file", output: "contents", isError: false },
              { callId: "toolu_b", name: "read_file", output: "no such file", isError: true },
            ],
          },
          { role: "assistant", text: "", toolCalls: [] },
          { role: "user", text: "Answer now." },
        ],
      },
      io,
    );
    assert.deepEqual(at(fake.calls[0]?.body, "messages"), [
      { role: "user", content: "Hello" },
      { role: "assistant", content: received },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "toolu_a", content: "contents" },
          { type: "tool_result", tool_use_id: "toolu_b", content: "no such file", is_error: true },
        ],
      },
      // The empty assistant turn is left out; an empty content array is invalid.
      { role: "user", content: "Answer now." },
    ]);
  });

  it("rebuilds an assistant turn that has no provider form", async () => {
    const { fake, client, io } = setup([{ json: { content: [], stop_reason: "end_turn" } }], {
      stream: false,
    });
    await client.complete(
      {
        ...request,
        turns: [
          { role: "user", text: "Hello" },
          {
            role: "assistant",
            text: "Reading.",
            toolCalls: [{ id: "toolu_a", name: "read_file", input: undefined, inputError: "bad" }],
          },
        ],
      },
      io,
    );
    assert.deepEqual(at(fake.calls[0]?.body, "messages", 1), {
      role: "assistant",
      content: [
        { type: "text", text: "Reading." },
        { type: "tool_use", id: "toolu_a", name: "read_file", input: {} },
      ],
    });
  });
});

describe("Anthropic client: replies", () => {
  it("reads a whole response and sums the three input counters", async () => {
    const { client, io, text } = setup(
      [
        {
          json: {
            model: "served-model",
            content: [
              { type: "text", text: "Hello " },
              { type: "text", text: "there" },
            ],
            stop_reason: "end_turn",
            usage: {
              input_tokens: 40,
              cache_creation_input_tokens: 10,
              cache_read_input_tokens: 200,
              output_tokens: 12,
            },
          },
        },
      ],
      { stream: false },
    );
    const reply = await client.complete(request, io);
    assert.equal(reply.text, "Hello there");
    assert.equal(reply.stop, "end");
    assert.equal(reply.model, "served-model");
    assert.deepEqual(reply.usage, { inputTokens: 250, outputTokens: 12, cachedInputTokens: 200 });
    assert.deepEqual(text, ["Hello there"]);
  });

  it("assembles a streamed answer, ignoring pings and unknown events, with cumulative usage", async () => {
    const { client, io, text } = setup([
      {
        chunks: namedEvents([
          start(),
          blockStart(0, { type: "text", text: "" }),
          { type: "ping" },
          blockDelta(0, { type: "text_delta", text: "Hel" }),
          { type: "event_from_the_future" },
          blockDelta(0, { type: "text_delta", text: "lo" }),
          blockStop(0),
          messageDelta("end_turn"),
          messageStop,
        ]),
      },
    ]);
    const reply = await client.complete(request, io);
    assert.equal(reply.text, "Hello");
    assert.equal(reply.stop, "end");
    assert.equal(reply.model, "served-model");
    assert.deepEqual(reply.usage, { inputTokens: 25, outputTokens: 15 });
    assert.deepEqual(text, ["Hel", "lo"]);
    assert.deepEqual(reply.replay, [{ type: "text", text: "Hello" }]);
  });

  it("assembles streamed tool calls and keeps signed reasoning blocks intact for replay", async () => {
    const { client, io, thinking } = setup([
      {
        chunks: namedEvents([
          start(),
          blockStart(0, { type: "thinking", thinking: "", signature: "" }),
          blockDelta(0, { type: "thinking_delta", thinking: "Look at the file." }),
          blockDelta(0, { type: "signature_delta", signature: "sig-invented" }),
          blockStop(0),
          blockStart(1, { type: "tool_use", id: "toolu_a", name: "read_file", input: {} }),
          blockDelta(1, { type: "input_json_delta", partial_json: "" }),
          blockDelta(1, { type: "input_json_delta", partial_json: '{"path": "src' }),
          blockDelta(1, { type: "input_json_delta", partial_json: '/a.ts"}' }),
          blockStop(1),
          blockStart(2, { type: "tool_use", id: "toolu_b", name: "list_dir", input: {} }),
          blockStop(2),
          messageDelta("tool_use", { output_tokens: 60 }),
          messageStop,
        ]),
      },
    ]);
    const reply = await client.complete({ ...request, tools: [tool] }, io);
    assert.equal(reply.stop, "tool-calls");
    assert.deepEqual(reply.toolCalls, [
      { id: "toolu_a", name: "read_file", input: { path: "src/a.ts" } },
      { id: "toolu_b", name: "list_dir", input: {} },
    ]);
    assert.deepEqual(thinking, ["Look at the file."]);
    assert.deepEqual(reply.replay, [
      { type: "thinking", thinking: "Look at the file.", signature: "sig-invented" },
      { type: "tool_use", id: "toolu_a", name: "read_file", input: { path: "src/a.ts" } },
      { type: "tool_use", id: "toolu_b", name: "list_dir", input: {} },
    ]);
  });

  it("marks streamed tool input that does not parse, and reads a block that never closed", async () => {
    const { client, io } = setup([
      {
        chunks: namedEvents([
          start(),
          blockStart(0, { type: "tool_use", id: "toolu_a", name: "read_file", input: {} }),
          blockDelta(0, { type: "input_json_delta", partial_json: '{"path": ' }),
          blockStop(0),
          blockStart(1, { type: "tool_use", id: "toolu_b", name: "read_file", input: {} }),
          blockDelta(1, { type: "input_json_delta", partial_json: '{"path":"b.ts"}' }),
          messageDelta("tool_use"),
          messageStop,
        ]),
      },
    ]);
    const reply = await client.complete({ ...request, tools: [tool] }, io);
    assert.equal(reply.toolCalls[0]?.input, undefined);
    assert.match(reply.toolCalls[0]?.inputError ?? "", /not valid JSON/u);
    assert.deepEqual(reply.toolCalls[1]?.input, { path: "b.ts" });
  });

  it("maps stop reasons, and runs tool calls only for a tool_use stop", async () => {
    const content = [
      { type: "text", text: "x" },
      { type: "tool_use", id: "toolu_a", name: "read_file", input: { path: "a" } },
    ];
    const cases: [string | null, string, number][] = [
      ["end_turn", "end", 0],
      ["stop_sequence", "end", 0],
      ["tool_use", "tool-calls", 1],
      ["max_tokens", "truncated", 0],
      ["model_context_window_exceeded", "truncated", 0],
      ["refusal", "refused", 0],
      ["pause_turn", "other", 0],
      ["schema_enforcement_failed", "other", 0],
      ["a_new_reason", "other", 0],
    ];
    for (const [stop_reason, expected, calls] of cases) {
      const { client, io } = setup([{ json: { content, stop_reason } }], { stream: false });
      const reply = await client.complete(request, io);
      assert.equal(reply.stop, expected, String(stop_reason));
      assert.equal(reply.toolCalls.length, calls, String(stop_reason));
    }
  });
});

describe("Anthropic client: failures", () => {
  async function failure(script: Scripted) {
    const { client, io } = setup([script]);
    try {
      await client.complete(request, io);
    } catch (error) {
      return error;
    }
    return assert.fail("expected the request to fail");
  }
  const body = (type: string, message: string, error_code?: string) => ({
    type: "error",
    error: { type, message, ...(error_code === undefined ? {} : { details: { error_code } }) },
    request_id: "req_invented",
  });

  it("tells a rate limit from a spend cap by the error code, not the shared type", async () => {
    const limited = await failure({
      status: 429,
      headers: { "retry-after": "12" },
      json: body("rate_limit_error", "Rate limited"),
    });
    assert.deepEqual(classifyDirectError(limited, { local: false }), {
      class: "capacity",
      detail: "HTTP 429: rate_limit_error: Rate limited",
      resetAt: new Date("2026-03-01T00:00:12.000Z"),
    });
    const capped = await failure({
      status: 429,
      json: body(
        "rate_limit_error",
        "You have reached your API usage limits",
        "enforced_spend_limit_reached",
      ),
    });
    const verdict = classifyDirectError(capped, { local: false });
    assert.equal(verdict.class, "usage-exhausted");
    assert.equal(verdict.resetAt, undefined);
  });

  it("classifies auth, billing, overload and server errors", async () => {
    const cases: [Scripted, string][] = [
      [{ status: 401, json: body("authentication_error", "invalid x-api-key") }, "auth"],
      [{ status: 403, json: body("permission_error", "not allowed") }, "auth"],
      [{ status: 402, json: body("billing_error", "payment issue") }, "usage-exhausted"],
      [{ status: 529, json: body("overloaded_error", "Overloaded") }, "capacity"],
      [{ status: 500, json: body("api_error", "internal") }, "capacity"],
      [
        {
          status: 500,
          headers: { "x-should-retry": "false" },
          json: body("api_error", "internal"),
        },
        "failed",
      ],
      [{ status: 400, json: body("invalid_request_error", "bad request") }, "failed"],
      [{ status: 413, json: body("request_too_large", "too large") }, "failed"],
    ];
    for (const [script, expected] of cases) {
      assert.equal(classifyDirectError(await failure(script), { local: false }).class, expected);
    }
  });

  it("raises an error event sent inside a started stream, classified by its type", async () => {
    const error = await failure({
      chunks: namedEvents([
        start(),
        blockStart(0, { type: "text", text: "" }),
        blockDelta(0, { type: "text_delta", text: "par" }),
        { type: "error", error: { type: "overloaded_error", message: "Overloaded" } } as {
          type: string;
        },
      ]),
    });
    assert.ok(error instanceof ProviderApiError);
    assert.equal(error.status, null);
    assert.equal(error.errorType, "overloaded_error");
    assert.equal(classifyDirectError(error, { local: false }).class, "capacity");
  });

  it("treats a stream without a stop as a dropped connection, and a body without content as unreadable", async () => {
    const dropped = await failure({
      chunks: namedEvents([start(), blockStart(0, { type: "text", text: "" })]),
    });
    assert.ok(dropped instanceof ProviderConnectionError);
    const { client, io } = setup([{ json: { nothing: true } }], { stream: false });
    await assert.rejects(client.complete(request, io), ProviderProtocolError);
  });

  it("probes the models listing", async () => {
    const { fake, client, io } = setup([{ json: { data: [] } }]);
    assert.deepEqual(await client.probe(io), { ok: true });
    assert.equal(fake.calls[0]?.url, `${BASE}/v1/models`);
    assert.equal(fake.calls[0]?.headers["x-api-key"], "test-key-value");
  });
});

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  classifyDirectError,
  ProviderApiError,
  ProviderConnectionError,
  ProviderProtocolError,
} from "../../../src/runners/direct/errors.js";
import { createOpenAiCompatibleClient } from "../../../src/runners/direct/openai.js";
import type { OpenAiCompatibleOptions } from "../../../src/runners/direct/openai.js";
import type { ModelRequest, ProviderIo } from "../../../src/runners/direct/types.js";
import { at, dataEvents, FakeFetch } from "./helpers.js";
import type { Scripted } from "./helpers.js";

const BASE = "http://localhost:11434/v1";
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

function setup(script: readonly Scripted[], options: Partial<OpenAiCompatibleOptions> = {}) {
  const fake = new FakeFetch(script);
  const client = createOpenAiCompatibleClient({ baseUrl: BASE, ...options });
  const text: string[] = [];
  const thinking: string[] = [];
  const io: ProviderIo = {
    fetch: fake.fetch,
    signal: new AbortController().signal,
    now: () => new Date("2026-03-01T00:00:00.000Z"),
    onText: (piece) => text.push(piece),
    onThinking: (piece) => thinking.push(piece),
  };
  return { fake, client, io, text, thinking };
}

function chunk(delta: unknown, finish: string | null = null) {
  return {
    object: "chat.completion.chunk",
    model: MODEL,
    choices: [{ index: 0, delta, finish_reason: finish }],
  };
}

const usageChunk = {
  object: "chat.completion.chunk",
  model: MODEL,
  choices: [],
  usage: {
    prompt_tokens: 120,
    completion_tokens: 30,
    prompt_tokens_details: { cached_tokens: 100 },
  },
};

describe("OpenAI-compatible client: request", () => {
  it("sends a minimal streaming request with no key, no tool_choice and no sampling fields", async () => {
    const { fake, client, io } = setup([
      { chunks: dataEvents([chunk({ content: "Hi" }, "stop")]) },
    ]);
    await client.complete({ ...request, system: "Be brief." }, io);
    const call = fake.calls[0];
    assert.equal(call?.url, `${BASE}/chat/completions`);
    assert.equal(call.method, "POST");
    assert.equal(call.headers["authorization"], undefined);
    assert.deepEqual(call.body, {
      model: MODEL,
      messages: [
        { role: "system", content: "Be brief." },
        { role: "user", content: "Hello" },
      ],
      stream: true,
      stream_options: { include_usage: true },
    });
  });

  it("sends the key as a bearer token and tolerates a trailing slash in the base URL", async () => {
    const { fake, client, io } = setup([{ json: { choices: [{ message: { content: "ok" } }] } }], {
      baseUrl: `${BASE}/`,
      stream: false,
    });
    await client.complete(request, { ...io, apiKey: "test-key-value" });
    assert.equal(fake.calls[0]?.url, `${BASE}/chat/completions`);
    assert.equal(fake.calls[0]?.headers["authorization"], "Bearer test-key-value");
    assert.equal(at(fake.calls[0]?.body, "stream"), false);
    assert.equal(at(fake.calls[0]?.body, "stream_options"), undefined);
  });

  it("sends tools, the output limit under the configured field, effort only when asked, and extra fields without letting them override core ones", async () => {
    const reply = { json: { choices: [{ message: { content: "ok" }, finish_reason: "stop" }] } };
    const full: ModelRequest = { ...request, tools: [tool], maxOutputTokens: 512, effort: "low" };

    const plain = setup([reply], { stream: false });
    await plain.client.complete(full, plain.io);
    assert.equal(at(plain.fake.calls[0]?.body, "max_completion_tokens"), 512);
    assert.equal(at(plain.fake.calls[0]?.body, "reasoning_effort"), undefined);
    assert.equal(at(plain.fake.calls[0]?.body, "tool_choice"), undefined);
    assert.deepEqual(at(plain.fake.calls[0]?.body, "tools"), [
      { type: "function", function: tool },
    ]);

    const tuned = setup([reply], {
      stream: false,
      maxTokensField: "max_tokens",
      sendEffort: true,
      systemRole: "developer",
      extraBody: { seed: 7, model: "other-model", messages: [] },
    });
    await tuned.client.complete({ ...full, system: "S" }, tuned.io);
    const body = tuned.fake.calls[0]?.body;
    assert.equal(at(body, "max_tokens"), 512);
    assert.equal(at(body, "max_completion_tokens"), undefined);
    assert.equal(at(body, "reasoning_effort"), "low");
    assert.equal(at(body, "seed"), 7);
    assert.equal(at(body, "model"), MODEL);
    assert.equal(at(body, "messages", 0, "role"), "developer");
  });

  it("translates a tool round trip into assistant and tool messages", async () => {
    const { fake, client, io } = setup(
      [{ json: { choices: [{ message: { content: "done" } }] } }],
      {
        stream: false,
      },
    );
    await client.complete(
      {
        ...request,
        tools: [tool],
        turns: [
          { role: "user", text: "Hello" },
          {
            role: "assistant",
            text: "",
            toolCalls: [
              { id: "call_1", name: "read_file", input: { path: "src/a.ts" } },
              { id: "call_2", name: "read_file", input: undefined, inputError: "bad" },
            ],
          },
          {
            role: "tool",
            results: [
              { callId: "call_1", name: "read_file", output: "contents", isError: false },
              { callId: "call_2", name: "read_file", output: "bad arguments", isError: true },
            ],
          },
        ],
      },
      io,
    );
    assert.deepEqual(at(fake.calls[0]?.body, "messages"), [
      { role: "user", content: "Hello" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "call_1",
            type: "function",
            function: { name: "read_file", arguments: '{"path":"src/a.ts"}' },
          },
          { id: "call_2", type: "function", function: { name: "read_file", arguments: "{}" } },
        ],
      },
      { role: "tool", tool_call_id: "call_1", content: "contents" },
      { role: "tool", tool_call_id: "call_2", content: "ERROR: bad arguments" },
    ]);
  });

  it("refuses a credential in a header or in the URL at construction", () => {
    assert.throws(
      () =>
        createOpenAiCompatibleClient({
          baseUrl: BASE,
          headers: { accept: `Zq${"7b".repeat(20)}` },
        }),
      /must not carry a credential/u,
    );
    assert.throws(() => createOpenAiCompatibleClient({ baseUrl: "http://user:pw@localhost/v1" }));
    assert.throws(() => createOpenAiCompatibleClient({ baseUrl: "file:///etc" }));
    assert.throws(() => createOpenAiCompatibleClient({ baseUrl: "not a url" }));
  });

  it("lets only the named protocol headers be set, in any letter case", () => {
    const set = (name: string) => () =>
      createOpenAiCompatibleClient({ baseUrl: BASE, headers: { [name]: "x" } });
    const refused = [
      ...["Authorization", "PROXY-AUTHORIZATION", "x-api-key", "X-Goog-Api-Key", "x-auth-token"],
      ...["Cookie", "host", "Host", "X-Forwarded-For", "x-title", "anthropic-version-2", ""],
    ];
    for (const name of refused) {
      assert.throws(
        set(name),
        /may not be set\. Allowed are accept, anthropic-beta, anthropic-version, content-type;/u,
        name,
      );
    }
    for (const name of ["Accept", "Content-Type", "anthropic-version", "ANTHROPIC-BETA"]) {
      assert.doesNotThrow(set(name), name);
    }
  });
});

describe("OpenAI-compatible client: replies", () => {
  it("reads a whole response with usage", async () => {
    const { client, io, text } = setup(
      [
        {
          json: {
            model: "served-model",
            choices: [
              { message: { role: "assistant", content: "Hello there" }, finish_reason: "stop" },
            ],
            usage: { prompt_tokens: 9, completion_tokens: 3, total_tokens: 12 },
          },
        },
      ],
      { stream: false },
    );
    const reply = await client.complete(request, io);
    assert.equal(reply.text, "Hello there");
    assert.equal(reply.stop, "end");
    assert.equal(reply.model, "served-model");
    assert.deepEqual(reply.usage, { inputTokens: 9, outputTokens: 3 });
    assert.deepEqual(reply.toolCalls, []);
    assert.deepEqual(text, ["Hello there"]);
  });

  it("assembles streamed text, reasoning and the final usage chunk", async () => {
    const { client, io, text, thinking } = setup([
      {
        chunks: dataEvents([
          chunk({ role: "assistant", content: "" }),
          chunk({ reasoning_content: "thinking it over" }),
          chunk({ content: "Hel" }),
          chunk({ content: "lo" }),
          chunk({}, "stop"),
          usageChunk,
        ]),
      },
    ]);
    const reply = await client.complete(request, io);
    assert.equal(reply.text, "Hello");
    assert.equal(reply.stop, "end");
    assert.deepEqual(reply.usage, { inputTokens: 120, outputTokens: 30, cachedInputTokens: 100 });
    assert.deepEqual(text, ["Hel", "lo"]);
    assert.deepEqual(thinking, ["thinking it over"]);
  });

  it("assembles streamed tool calls from fragments, by index", async () => {
    const { client, io } = setup([
      {
        chunks: dataEvents([
          chunk({
            tool_calls: [
              {
                index: 0,
                id: "call_a",
                type: "function",
                function: { name: "read_file", arguments: "" },
              },
            ],
          }),
          chunk({ tool_calls: [{ index: 0, function: { arguments: '{"pa' } }] }),
          chunk({
            tool_calls: [
              { index: 1, id: "call_b", function: { name: "list_dir", arguments: "{}" } },
            ],
          }),
          chunk({ tool_calls: [{ index: 0, function: { arguments: 'th":"src/a.ts"}' } }] }),
          chunk({}, "tool_calls"),
        ]),
      },
    ]);
    const reply = await client.complete({ ...request, tools: [tool] }, io);
    assert.equal(reply.stop, "tool-calls");
    assert.deepEqual(reply.toolCalls, [
      { id: "call_a", name: "read_file", input: { path: "src/a.ts" } },
      { id: "call_b", name: "list_dir", input: {} },
    ]);
    assert.deepEqual(
      at(reply.replay, "tool_calls", 0, "function", "arguments"),
      '{"path":"src/a.ts"}',
    );
  });

  it("marks arguments that are not a JSON object instead of guessing, and replays them as an empty object", async () => {
    const { client, io } = setup(
      [
        {
          json: {
            choices: [
              {
                message: {
                  content: null,
                  tool_calls: [
                    {
                      id: "call_a",
                      type: "function",
                      function: { name: "read_file", arguments: '{"path": ' },
                    },
                    { type: "function", function: { name: "read_file", arguments: "[1]" } },
                    {
                      id: "call_c",
                      type: "function",
                      function: { name: "read_file", arguments: { path: "b" } },
                    },
                  ],
                },
                finish_reason: "stop",
              },
            ],
          },
        },
      ],
      { stream: false },
    );
    const reply = await client.complete({ ...request, tools: [tool] }, io);
    // Some servers say `stop` for a tool turn; the calls decide.
    assert.equal(reply.stop, "tool-calls");
    assert.equal(reply.toolCalls[0]?.input, undefined);
    assert.match(reply.toolCalls[0]?.inputError ?? "", /not valid JSON/u);
    assert.equal(reply.toolCalls[1]?.id, "call_1");
    assert.match(reply.toolCalls[1]?.inputError ?? "", /JSON object/u);
    assert.deepEqual(reply.toolCalls[2]?.input, { path: "b" });
    assert.equal(at(reply.replay, "tool_calls", 0, "function", "arguments"), "{}");
  });

  it("maps finish reasons, and never runs tool calls from a cut-off or refused answer", async () => {
    const call = { id: "c", type: "function", function: { name: "read_file", arguments: "{}" } };
    const cases: [unknown, string][] = [
      [{ message: { content: "x" }, finish_reason: "length" }, "truncated"],
      [{ message: { content: "x", tool_calls: [call] }, finish_reason: "length" }, "truncated"],
      [{ message: { content: "" }, finish_reason: "content_filter" }, "refused"],
      [
        { message: { content: null, refusal: "I cannot help with that." }, finish_reason: "stop" },
        "refused",
      ],
      [{ message: { content: "x" }, finish_reason: "something_new" }, "other"],
      [{ message: { content: "x" } }, "other"],
    ];
    for (const [choice, expected] of cases) {
      const { client, io } = setup([{ json: { choices: [choice] } }], { stream: false });
      const reply = await client.complete(request, io);
      assert.equal(reply.stop, expected);
      assert.deepEqual(reply.toolCalls, []);
    }
  });

  it("rejects a 2xx body it cannot read", async () => {
    const empty = setup([{ json: { choices: [] } }], { stream: false });
    await assert.rejects(empty.client.complete(request, empty.io), ProviderProtocolError);
    const notJson = setup([{ chunks: ["<html>"] }], { stream: false });
    await assert.rejects(notJson.client.complete(request, notJson.io), ProviderProtocolError);
    const badEvent = setup([{ chunks: ["data: {oops\n\n"] }]);
    await assert.rejects(badEvent.client.complete(request, badEvent.io), ProviderProtocolError);
  });

  it("stops a runaway reply at the configured size", async () => {
    const { client, io } = setup(
      [
        {
          chunks: dataEvents([
            chunk({ content: "a".repeat(40) }),
            chunk({ content: "b".repeat(40) }),
          ]),
        },
      ],
      { maxReplyChars: 50 },
    );
    await assert.rejects(client.complete(request, io), /size limit/u);
  });
});

describe("OpenAI-compatible client: failures", () => {
  async function failure(script: Scripted, options: Partial<OpenAiCompatibleOptions> = {}) {
    const { client, io } = setup([script], options);
    try {
      await client.complete(request, { ...io, apiKey: "test-key-value" });
    } catch (error) {
      return error;
    }
    return assert.fail("expected the request to fail");
  }

  it("classifies 429 by its body: a rate limit is capacity with a reset time, a spent quota is exhaustion", async () => {
    const limited = await failure({
      status: 429,
      headers: { "retry-after": "20" },
      json: {
        error: { message: "Too many requests", type: "rate_limit_error", code: "slow_down" },
      },
    });
    assert.deepEqual(classifyDirectError(limited, { local: false }), {
      class: "capacity",
      detail: "HTTP 429: rate_limit_error/slow_down: Too many requests",
      resetAt: new Date("2026-03-01T00:00:20.000Z"),
    });
    const spent = await failure({
      status: 429,
      json: {
        error: {
          message: "You exceeded your quota",
          type: "insufficient_quota",
          code: "insufficient_quota",
        },
      },
    });
    assert.equal(classifyDirectError(spent, { local: false }).class, "usage-exhausted");
  });

  it("classifies 401 as auth without echoing the key", async () => {
    const error = await failure({
      status: 401,
      json: { error: { message: "Incorrect API key provided", type: "invalid_request_error" } },
    });
    assert.equal(classifyDirectError(error, { local: false }).class, "auth");
    assert.ok(error instanceof ProviderApiError);
    assert.ok(!JSON.stringify({ m: error.message, s: error.stack }).includes("test-key-value"));
  });

  it("classifies a 5xx, a plain-text gateway error and a loading local model as capacity", async () => {
    for (const script of [
      { status: 500, json: { error: { message: "server error", type: "server_error" } } },
      { status: 502, chunks: ["Bad Gateway"] },
      { status: 503, json: { error: "model is loading" } },
    ]) {
      assert.equal(classifyDirectError(await failure(script), { local: true }).class, "capacity");
    }
  });

  it("classifies a refused connection as capacity", async () => {
    const refused = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    const error = await failure({ throws: new TypeError("fetch failed", { cause: refused }) });
    assert.ok(error instanceof ProviderConnectionError);
    assert.equal(error.code, "ECONNREFUSED");
    assert.deepEqual(classifyDirectError(error, { local: true }), {
      class: "capacity",
      detail: "connection failed: ECONNREFUSED",
      replyLost: true,
    });
  });

  it("treats a stream that drops or ends without a finish as a transient connection failure", async () => {
    const dropped = await failure({
      chunks: dataEvents([chunk({ content: "par" })], false),
      dropAfterChunks: true,
    });
    assert.ok(dropped instanceof ProviderConnectionError);
    const silent = await failure({ chunks: dataEvents([chunk({ content: "par" })], false) });
    assert.ok(silent instanceof ProviderConnectionError);
  });

  it("raises an error sent inside a started stream", async () => {
    const error = await failure({
      chunks: dataEvents([
        chunk({ content: "par" }),
        { error: { message: "overloaded", type: "server_error" } },
      ]),
    });
    assert.ok(error instanceof ProviderApiError);
    assert.equal(error.status, null);
    assert.equal(classifyDirectError(error, { local: false }).class, "capacity");
  });

  it("lets an abort through untouched", async () => {
    const controller = new AbortController();
    controller.abort();
    const { client, io } = setup([{ json: {} }]);
    const error: unknown = await client
      .complete(request, { ...io, signal: controller.signal })
      .catch((e: unknown) => e);
    assert.ok(error instanceof DOMException);
    assert.deepEqual(classifyDirectError(error, { local: false }), {
      class: "failed",
      detail: "aborted",
    });
  });

  it("probes the models listing without starting a generation", async () => {
    const { fake, client, io } = setup([{ json: { data: [] } }, { status: 401, json: {} }]);
    assert.deepEqual(await client.probe(io), { ok: true });
    assert.equal(fake.calls[0]?.url, `${BASE}/models`);
    assert.equal(fake.calls[0]?.method, "GET");
    await assert.rejects(client.probe(io), ProviderApiError);
  });
});

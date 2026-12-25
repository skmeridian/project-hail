import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { ProviderProtocolError } from "../../../src/runners/direct/errors.js";
import { fetchThroughModelClient } from "../../../src/runners/direct/hostTransport.js";
import { createDirectRunner } from "../../../src/runners/direct/runner.js";
import type {
  AgentEvent,
  InProcessContext,
  ModelClient,
  ModelResponse,
} from "../../../src/runners/types.js";
import { makeRequest, resultBlock } from "./helpers.js";

const BASE = "http://localhost:8000/v1";

/** A scripted host-mediated model client that records what it was asked to send. */
function fakeModel(replies: ModelResponse[]): {
  model: ModelClient;
  posts: { path: string; body: unknown }[];
} {
  const posts: { path: string; body: unknown }[] = [];
  return {
    posts,
    model: {
      endpoint: BASE,
      post: (path, body) => {
        posts.push({ path, body });
        const reply = replies.shift();
        return reply === undefined
          ? Promise.reject(new Error("script exhausted"))
          : Promise.resolve(reply);
      },
    },
  };
}

const ok = (content: string): ModelResponse => ({
  status: 200,
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    choices: [{ message: { content }, finish_reason: "stop" }],
    usage: { prompt_tokens: 7, completion_tokens: 3 },
  }),
});

describe("host-mediated transport", () => {
  it("uses only the mediated client when the host supplies one, and reads no secret", async () => {
    const { model, posts } = fakeModel([ok(resultBlock())]);
    const events: AgentEvent[] = [];
    const context: InProcessContext = {
      emit: (event) => events.push(event),
      signal: new AbortController().signal,
      model,
      fetch: () => Promise.reject(new Error("the raw fetch must not be used")),
      secret: () => {
        throw new Error("no secret may be read");
      },
    };
    const runner = createDirectRunner({
      id: "local-review",
      provider: { kind: "openai-compatible", baseUrl: `${BASE}/`, stream: false },
      mode: "single-shot",
      model: "example-model",
    });
    const result = await runner.run(
      makeRequest({ auth: { mode: "api-key", apiKeyEnv: ["EXAMPLE_API_KEY"] } }),
      context,
    );
    assert.equal(result.finalMessage, resultBlock());
    assert.deepEqual(result.usage, { inputTokens: 7, outputTokens: 3, turns: 1 });
    assert.equal(posts.length, 1);
    assert.equal(posts[0]?.path, "/chat/completions");
    assert.equal((posts[0]?.body as { model: string }).model, "example-model");
  });

  it("classifies a mediated error response like a direct one", async () => {
    const { model } = fakeModel([
      {
        status: 429,
        headers: { "retry-after": "30" },
        body: JSON.stringify({ error: { message: "slow down" } }),
      },
    ]);
    const mediated = fetchThroughModelClient(model, BASE);
    const response = await mediated(`${BASE}/chat/completions`, { method: "POST", body: "{}" });
    assert.equal(response.status, 429);
    assert.equal(response.headers.get("retry-after"), "30");
  });

  it("passes the named protocol headers on and nothing else", async () => {
    let given: Readonly<Record<string, string>> | undefined;
    const model: ModelClient = {
      endpoint: BASE,
      post: (_path, _body, options) => {
        given = options?.headers;
        return Promise.resolve(ok("fine"));
      },
    };
    await fetchThroughModelClient(model, BASE)(`${BASE}/messages`, {
      method: "POST",
      headers: {
        ...{ "Anthropic-Version": "1", "anthropic-beta": "2", "Content-Type": "application/json" },
        ...{ Authorization: "invented", "X-Api-Key": "invented", "x-goog-api-key": "invented" },
        ...{ "X-Auth-Token": "invented", Host: "elsewhere.example" },
      },
      body: "{}",
    });
    assert.deepEqual(given, {
      ...{ "anthropic-version": "1", "anthropic-beta": "2", "content-type": "application/json" },
    });
  });

  it("refuses a URL outside the endpoint, a non-POST request and an invalid status", async () => {
    const { model, posts } = fakeModel([{ status: 99, headers: {}, body: "" }]);
    const mediated = fetchThroughModelClient(model, BASE);
    await assert.rejects(
      mediated("http://localhost:8000/v1-other/chat/completions", { method: "POST", body: "{}" }),
      ProviderProtocolError,
    );
    await assert.rejects(
      mediated("http://elsewhere.example/v1/chat", { method: "POST", body: "{}" }),
      ProviderProtocolError,
    );
    await assert.rejects(mediated(`${BASE}/models`), ProviderProtocolError);
    assert.equal(posts.length, 0);
    await assert.rejects(
      mediated(`${BASE}/chat/completions`, { method: "POST", body: "{}" }),
      /invalid status/u,
    );
  });
});

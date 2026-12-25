// The Anthropic Messages runner over real HTTP, against a server of the test
// itself. Every answer and the key are invented; nothing leaves the machine.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { IncomingHttpHeaders } from "node:http";
import { test } from "node:test";

import { DEFAULT_ANTHROPIC_VERSION } from "../../../src/runners/direct/anthropic.js";
import { createDirectRunner } from "../../../src/runners/direct/runner.js";
import type { InProcessContext, ModelClient } from "../../../src/runners/types.js";
import { makeRequest, resultBlock } from "./helpers.js";

interface Seen {
  readonly url: string | undefined;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
}

/** Like the vendor, it refuses a request without a version header or without the key. */
async function withServer(use: (base: string, seen: Seen[]) => Promise<void>): Promise<void> {
  const seen: Seen[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (piece: string) => (body += piece));
    request.on("end", () => {
      const { headers, url } = request;
      seen.push({ url, headers, body });
      const refused = headers["anthropic-version"] === undefined ? 400 : 401;
      const accepted = refused === 401 && headers["x-api-key"] === "invented-key";
      response.writeHead(accepted ? 200 : refused, { "content-type": "application/json" });
      response.end(
        JSON.stringify(
          accepted
            ? {
                ...{ id: "msg_invented", type: "message", role: "assistant" },
                ...{ model: "served-model", stop_reason: "end_turn" },
                content: [{ type: "text", text: resultBlock() }],
                usage: { input_tokens: 7, output_tokens: 3 },
              }
            : { type: "error", error: { type: "invalid_request_error", message: "refused" } },
        ),
      );
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(typeof address === "object" && address !== null);
  try {
    await use(`http://127.0.0.1:${String(address.port)}`, seen);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

const run = (
  baseUrl: string,
  context: Partial<InProcessContext>,
  headers: Readonly<Record<string, string>> = {},
) =>
  createDirectRunner({
    ...{ id: "local-review", mode: "single-shot", model: "example-model" },
    provider: { kind: "anthropic", baseUrl, headers, stream: false },
  }).run(makeRequest({ auth: { mode: "api-key", apiKeyEnv: ["EXAMPLE_API_KEY"] } }), {
    emit: () => undefined,
    signal: new AbortController().signal,
    fetch: () => Promise.reject(new Error("the raw fetch must not be used")),
    secret: () => {
      throw new Error("no secret may be read");
    },
    ...context,
  });

test("a run over HTTP sends the version and the key and reads the answer", async () => {
  await withServer(async (base, seen) => {
    const result = await run(base, { fetch, secret: () => "invented-key" });
    assert.equal(result.finalMessage, resultBlock());
    assert.deepEqual(result.usage, { inputTokens: 7, outputTokens: 3, turns: 1 });
    assert.equal(seen[0]?.url, "/v1/messages");
    assert.equal(seen[0]?.headers["anthropic-version"], DEFAULT_ANTHROPIC_VERSION);
  });
});

test("through a host's model client the version arrives, and the key is the host's", async () => {
  await withServer(async (base, seen) => {
    const given: Readonly<Record<string, string>>[] = [];
    const model: ModelClient = {
      endpoint: base,
      post: async (path, body, options = {}) => {
        given.push(options.headers ?? {});
        const response = await fetch(`${base}${path}`, {
          method: "POST",
          headers: { ...options.headers, "x-api-key": "invented-key" },
          body: JSON.stringify(body),
        });
        const { status, headers } = response;
        return { status, headers: Object.fromEntries(headers), body: await response.text() };
      },
    };
    const result = await run(base, { model });
    assert.equal(result.finalMessage, resultBlock());
    assert.equal(seen[0]?.headers["anthropic-version"], DEFAULT_ANTHROPIC_VERSION);
    assert.equal(given[0]?.["x-api-key"], undefined, "the runner holds no key to hand over");
  });
});

test("a configured header in another letter case is sent once, and the client's own value wins", async () => {
  await withServer(async (base, seen) => {
    const headers = { "Content-Type": "text/plain", "Anthropic-Beta": "invented-feature" };
    await run(base, { fetch, secret: () => "invented-key" }, headers);
    assert.equal(seen[0]?.headers["content-type"], "application/json");
    assert.equal(seen[0]?.headers["anthropic-beta"], "invented-feature");
  });
});

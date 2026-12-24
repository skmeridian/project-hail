import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createAzureFunctionsHandler } from "../../src/deploy/azureFunctions.js";
import type { AzureHttpRequest } from "../../src/deploy/azureFunctions.js";
import { recorder } from "./recorder.js";

const URL_BASE = "https://hail-ingest.example.org";

/** An invented request built with the platform's own fetch-style `Request` class. */
function request(
  path: string,
  init: { method?: string; headers?: Record<string, string>; body?: Uint8Array | string } = {},
): Request {
  const method = init.method ?? "POST";
  return new Request(`${URL_BASE}${path}`, {
    method,
    headers: init.headers ?? {},
    ...(init.body === undefined ? {} : { body: init.body }),
  });
}

describe("createAzureFunctionsHandler", () => {
  it("passes method, path, lower-cased headers and the exact body bytes to the handler", async () => {
    const fake = recorder();
    const original = Uint8Array.from([0x7b, 0xff, 0xfe, 0x00, 0x0d, 0x0a, 0x7d]);
    const response = await createAzureFunctionsHandler(fake.handle)(
      request("/webhook/github?code=ignored", {
        headers: { "X-Hub-Signature-256": "sha256=invented", "X-GitHub-Event": "pull_request" },
        body: original,
      }),
      { invocationId: "invented" },
    );

    assert.equal(fake.calls.length, 1);
    const call = fake.calls[0];
    assert.ok(call);
    assert.equal(call.method, "POST");
    assert.equal(call.path, "/webhook/github");
    assert.equal(call.headers["x-hub-signature-256"], "sha256=invented");
    assert.equal(call.headers["x-github-event"], "pull_request");
    assert.deepEqual(call.rawBody, original);
    assert.deepEqual(response, { status: 202, headers: { "x-hail": "queued" }, body: "accepted" });
  });

  it("strips the default api route prefix when configured", async () => {
    const fake = recorder();
    const handler = createAzureFunctionsHandler(fake.handle, { stripPathPrefix: "api" });
    await handler(request("/api/webhook/gitlab", { body: "{}" }));
    await handler(request("/api/health", { method: "GET" }));
    assert.deepEqual(
      fake.calls.map((call) => `${call.method} ${call.path}`),
      ["POST /webhook/gitlab", "GET /health"],
    );
    assert.equal(fake.calls[1]?.rawBody.byteLength, 0);
  });

  it("refuses a declared oversize body with 413 without reading it", async () => {
    const fake = recorder();
    let read = false;
    const oversize: AzureHttpRequest = {
      method: "POST",
      url: `${URL_BASE}/webhook/github`,
      headers: [["Content-Length", "9"]],
      arrayBuffer: () => {
        read = true;
        return Promise.resolve(new ArrayBuffer(9));
      },
    };
    const response = await createAzureFunctionsHandler(fake.handle, { maxBodyBytes: 8 })(oversize);
    assert.equal(response.status, 413);
    assert.equal(read, false);
    assert.equal(fake.calls.length, 0);
  });

  it("refuses an actual oversize body with 413 when the declared length is absent or wrong", async () => {
    for (const headers of [[], [["content-length", "1"]], [["content-length", "abc"]]] as [
      string,
      string,
    ][][]) {
      const fake = recorder();
      const response = await createAzureFunctionsHandler(fake.handle, { maxBodyBytes: 8 })({
        method: "POST",
        url: `${URL_BASE}/webhook/github`,
        headers,
        arrayBuffer: () => Promise.resolve(new ArrayBuffer(9)),
      });
      assert.equal(response.status, 413);
      assert.equal(fake.calls.length, 0);
    }
  });

  it("stops reading an undeclared oversize body at the cap", async () => {
    const fake = recorder();
    let reads = 0;
    let cancelled = 0;
    let buffered = 0;
    const endless: AzureHttpRequest = {
      method: "POST",
      url: `${URL_BASE}/webhook/github`,
      headers: [],
      body: {
        getReader: () => ({
          // Never ends: only the cap can stop the read.
          read: () => {
            reads += 1;
            return Promise.resolve({ done: false, value: new Uint8Array(4) });
          },
          cancel: () => {
            cancelled += 1;
            return Promise.resolve();
          },
        }),
      },
      arrayBuffer: () => {
        buffered += 1;
        return Promise.resolve(new ArrayBuffer(0));
      },
    };
    const response = await createAzureFunctionsHandler(fake.handle, { maxBodyBytes: 8 })(endless);
    assert.equal(response.status, 413);
    assert.equal(reads, 3);
    assert.equal(cancelled, 1);
    assert.equal(buffered, 0);
    assert.equal(fake.calls.length, 0);
  });

  it("assembles a streamed body within the cap byte for byte", async () => {
    const fake = recorder();
    const parts = [Uint8Array.from([0x7b, 0xff]), new Uint8Array(0), Uint8Array.from([0x0d, 0x7d])];
    const streamed: AzureHttpRequest = {
      method: "POST",
      url: `${URL_BASE}/webhook/github`,
      headers: [],
      body: {
        getReader: () => ({
          read: () => {
            const value = parts.shift();
            return Promise.resolve(value === undefined ? { done: true } : { done: false, value });
          },
          cancel: () => Promise.resolve(),
        }),
      },
      arrayBuffer: () => Promise.reject(new Error("must not be called")),
    };
    const response = await createAzureFunctionsHandler(fake.handle, { maxBodyBytes: 4 })(streamed);
    assert.equal(response.status, 202);
    assert.deepEqual(fake.calls[0]?.rawBody, Uint8Array.from([0x7b, 0xff, 0x0d, 0x7d]));
  });

  it("turns handler, body-read and URL failures into a bare 500 and reports them", async () => {
    const failure = new Error("connection string invented-secret");
    const cases: { handle: ReturnType<typeof recorder>; req: AzureHttpRequest }[] = [
      { handle: recorder(undefined, failure), req: request("/webhook/github", { body: "{}" }) },
      {
        handle: recorder(),
        req: {
          method: "POST",
          url: `${URL_BASE}/webhook/github`,
          headers: [],
          arrayBuffer: () => Promise.reject(failure),
        },
      },
      {
        handle: recorder(),
        req: {
          method: "POST",
          url: "not a url",
          headers: [],
          arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
        },
      },
    ];
    for (const { handle, req } of cases) {
      const reported: unknown[] = [];
      const response = await createAzureFunctionsHandler(handle.handle, {
        onError: (error) => reported.push(error),
      })(req);
      assert.equal(response.status, 500);
      assert.equal(response.body, "internal error\n");
      assert.ok(!JSON.stringify(response).includes("invented-secret"));
      assert.equal(reported.length, 1);
    }
  });
});

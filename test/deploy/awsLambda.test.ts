import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createLambdaHandler, mapLambdaEvent } from "../../src/deploy/awsLambda.js";
import { recorder } from "./recorder.js";

/** An invented payload-format-2.0 event, as a function URL or an HTTP API delivers it. */
function event(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: "2.0",
    routeKey: "$default",
    rawPath: "/webhook/github",
    rawQueryString: "",
    headers: {
      "content-type": "application/json",
      "x-github-event": "pull_request",
      "x-github-delivery": "00000000-0000-4000-8000-000000000001",
      "x-hub-signature-256": "sha256=invented",
    },
    requestContext: {
      accountId: "000000000000",
      apiId: "exampleid",
      domainName: "exampleid.lambda-url.example-region.on.aws",
      http: {
        method: "POST",
        path: "/webhook/github",
        protocol: "HTTP/1.1",
        sourceIp: "192.0.2.1",
        userAgent: "invented-agent",
      },
      requestId: "req-1",
      routeKey: "$default",
      stage: "$default",
      timeEpoch: 1,
    },
    body: '{"action":"opened","repository":{"full_name":"octo-org/widgets"}}',
    isBase64Encoded: false,
    ...overrides,
  };
}

const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

describe("createLambdaHandler", () => {
  it("passes method, path, lower-cased headers and the exact text body to the handler", async () => {
    const fake = recorder();
    const body = '{"title":"caf\u00e9 \u2603","n":1}\r\n';
    const result = await createLambdaHandler(fake.handle)(
      event({ body, headers: { "X-Hub-Signature-256": "sha256=invented", Accept: "*/*" } }),
    );

    assert.equal(fake.calls.length, 1);
    const call = fake.calls[0];
    assert.ok(call);
    assert.equal(call.method, "POST");
    assert.equal(call.path, "/webhook/github");
    assert.deepEqual(
      { ...call.headers },
      { "x-hub-signature-256": "sha256=invented", accept: "*/*" },
    );
    assert.deepEqual(Buffer.from(call.rawBody), Buffer.from(body, "utf8"));
    assert.deepEqual(result, {
      statusCode: 202,
      headers: { "x-hail": "queued" },
      body: "accepted",
      isBase64Encoded: false,
    });
  });

  it("decodes a base64 body to the original bytes, including bytes that are not UTF-8", async () => {
    const fake = recorder();
    const original = Uint8Array.from([0x7b, 0xff, 0xfe, 0x00, 0x0d, 0x0a, 0x7d]);
    await createLambdaHandler(fake.handle)(
      event({ body: Buffer.from(original).toString("base64"), isBase64Encoded: true }),
    );
    assert.deepEqual(fake.calls[0]?.rawBody, original);
  });

  it("refuses malformed base64 with 400 and never calls the handler", async () => {
    for (const body of ["not base64!", "abc", "ab=c", "YWJj\n", "YQ==="]) {
      const fake = recorder();
      const result = await createLambdaHandler(fake.handle)(event({ body, isBase64Encoded: true }));
      assert.equal(result.statusCode, 400, body);
      assert.equal(fake.calls.length, 0, body);
    }
  });

  it("treats a missing or null body as empty", async () => {
    for (const body of [undefined, null]) {
      const fake = recorder();
      await createLambdaHandler(fake.handle)(event({ body }));
      assert.equal(fake.calls[0]?.rawBody.byteLength, 0);
    }
  });

  it("upper-cases the method and strips a configured stage prefix", async () => {
    const fake = recorder();
    const base = event();
    await createLambdaHandler(fake.handle, { stripPathPrefix: "/prod" })(
      event({
        rawPath: "/prod/health",
        body: undefined,
        requestContext: { ...(base["requestContext"] as object), http: { method: "get" } },
      }),
    );
    assert.equal(fake.calls[0]?.method, "GET");
    assert.equal(fake.calls[0]?.path, "/health");
  });

  it("answers 413 for an oversize body without calling the handler", async () => {
    const options = { maxBodyBytes: 8 };
    for (const overrides of [
      { body: "123456789" },
      { body: "\u2603\u2603\u2603" }, // three characters, nine bytes
      { body: Buffer.alloc(9).toString("base64"), isBase64Encoded: true },
    ]) {
      const fake = recorder();
      const result = await createLambdaHandler(fake.handle, options)(event(overrides));
      assert.equal(result.statusCode, 413);
      assert.equal(fake.calls.length, 0);
    }
    const fake = recorder();
    const atLimit = await createLambdaHandler(
      fake.handle,
      options,
    )(event({ body: Buffer.alloc(8).toString("base64"), isBase64Encoded: true }));
    assert.equal(atLimit.statusCode, 202);
    assert.equal(fake.calls[0]?.rawBody.byteLength, 8);
  });

  it("refuses events that are not payload format 2.0 with 500 and reports why", async () => {
    const formatOne = {
      version: "1.0",
      httpMethod: "POST",
      path: "/webhook/github",
      headers: {},
      body: "{}",
      isBase64Encoded: false,
    };
    const noMethod = event({ requestContext: {} });
    const noPath = event({ rawPath: undefined, requestContext: { http: { method: "POST" } } });
    const badBody = event({ body: { already: "parsed" } });
    for (const bad of [formatOne, noMethod, noPath, badBody, null, "text", [], 7]) {
      const fake = recorder();
      const reported: unknown[] = [];
      const result = await createLambdaHandler(fake.handle, {
        onError: (error) => reported.push(error),
      })(bad);
      assert.equal(result.statusCode, 500);
      assert.equal(result.body, "unsupported event\n");
      assert.equal(fake.calls.length, 0);
      assert.equal(reported.length, 1);
    }
  });

  it("turns a thrown error into a bare 500 and reports it without leaking its text", async () => {
    const failure = new Error("database password is hunter2-invented");
    const fake = recorder(undefined, failure);
    const reported: unknown[] = [];
    const result = await createLambdaHandler(fake.handle, {
      onError: (error) => reported.push(error),
    })(event());
    assert.equal(result.statusCode, 500);
    assert.equal(result.body, "internal error\n");
    assert.ok(!JSON.stringify(result).includes("hunter2"));
    assert.deepEqual(reported, [failure]);
  });

  it("still answers when the error sink itself throws", async () => {
    const fake = recorder(undefined, new Error("boom"));
    const result = await createLambdaHandler(fake.handle, {
      onError: () => {
        throw new Error("sink failed");
      },
    })(event());
    assert.equal(result.statusCode, 500);
  });

  it("base64-encodes a binary response body and respects the view's offset", async () => {
    const backing = Uint8Array.from([9, 9, 0xff, 0x00, 0x01, 9]);
    const fake = recorder({ status: 200, headers: {}, body: backing.subarray(2, 5) });
    const result = await createLambdaHandler(fake.handle)(event());
    assert.equal(result.isBase64Encoded, true);
    assert.deepEqual(Buffer.from(result.body, "base64"), Buffer.from([0xff, 0x00, 0x01]));
  });

  it("replaces an impossible handler status with 500", async () => {
    const fake = recorder({ status: 0, headers: {}, body: "x" });
    assert.equal((await createLambdaHandler(fake.handle)(event())).statusCode, 500);
  });
});

describe("mapLambdaEvent", () => {
  it("falls back to requestContext.http.path when rawPath is absent", () => {
    const mapping = mapLambdaEvent(event({ rawPath: undefined }));
    assert.ok(mapping.ok);
    assert.equal(mapping.request.path, "/webhook/github");
    assert.equal(text(mapping.request.rawBody).startsWith('{"action"'), true);
  });
});

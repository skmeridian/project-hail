import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { classifyError } from "../../../src/core/types.js";
import {
  classifyDirectError,
  MissingCredentialError,
  parseRetryAfter,
  ProviderApiError,
  ProviderConnectionError,
  ProviderProtocolError,
  readErrorBody,
  systemErrorCode,
} from "../../../src/runners/direct/errors.js";
import type { ProviderErrorBody } from "../../../src/runners/direct/errors.js";

function api(status: number | null, body: ProviderErrorBody = {}, retryAt?: Date, noRetry = false) {
  return new ProviderApiError({
    provider: "openai-compatible",
    status,
    body,
    noRetry,
    ...(retryAt === undefined ? {} : { retryAt }),
  });
}

const remote = { local: false };

describe("classifyDirectError", () => {
  const table: [string, unknown, string][] = [
    ["401", api(401, { type: "authentication_error" }), "auth"],
    ["403", api(403, { type: "permission_error" }), "auth"],
    ["402 billing", api(402, { type: "billing_error" }), "usage-exhausted"],
    ["429 plain rate limit", api(429, { type: "rate_limit_error" }), "capacity"],
    [
      "429 ramp limit",
      api(429, { type: "rate_limit_error", code: "ramp_limit_exceeded" }),
      "capacity",
    ],
    [
      "429 spend cap code",
      api(429, { type: "rate_limit_error", code: "enforced_spend_limit_reached" }),
      "usage-exhausted",
    ],
    ["429 quota type", api(429, { type: "insufficient_quota" }), "usage-exhausted"],
    ["429 credit code", api(429, { code: "credit_balance_exhausted" }), "usage-exhausted"],
    ["408", api(408), "capacity"],
    ["500", api(500, { type: "api_error" }), "capacity"],
    ["503 model loading", api(503, { message: "model is loading" }), "capacity"],
    ["529 overloaded", api(529, { type: "overloaded_error" }), "capacity"],
    ["500 with do-not-retry", api(500, {}, undefined, true), "failed"],
    ["400", api(400, { type: "invalid_request_error", code: "context_length_exceeded" }), "failed"],
    ["404 unknown model", api(404, { code: "model_not_found" }), "failed"],
    ["stream overloaded", api(null, { type: "overloaded_error" }), "capacity"],
    ["stream auth", api(null, { type: "authentication_error" }), "auth"],
    ["stream unknown", api(null, { type: "invalid_request_error" }), "failed"],
    ["connection refused", new ProviderConnectionError("ECONNREFUSED"), "capacity"],
    ["protocol", new ProviderProtocolError("response body is not JSON"), "failed"],
    ["missing key variable", new MissingCredentialError("EXAMPLE_API_KEY"), "auth"],
    ["abort", new DOMException("aborted", "AbortError"), "failed"],
    ["unknown error", new Error("boom"), "failed"],
    ["not an error", "boom", "failed"],
  ];
  for (const [name, error, expected] of table) {
    it(`${name} is ${expected}`, () => {
      assert.equal(classifyDirectError(error, remote).class, expected);
    });
  }

  it("never reports usage exhaustion for a local endpoint", () => {
    const quota = api(429, { type: "insufficient_quota" });
    assert.equal(classifyDirectError(quota, { local: true }).class, "capacity");
    assert.equal(classifyDirectError(api(402), { local: true }).class, "capacity");
    assert.equal(classifyDirectError(api(401), { local: true }).class, "auth");
  });

  it("carries the provider's stated reset time", () => {
    const at = new Date("2026-03-01T00:00:30.000Z");
    assert.deepEqual(classifyDirectError(api(429, {}, at), remote).resetAt, at);
    assert.equal(classifyDirectError(api(429), remote).resetAt, undefined);
  });

  it("does not decide by message text", () => {
    const misleading = api(400, { message: "rate limit quota exhausted unauthorized" });
    assert.equal(classifyDirectError(misleading, remote).class, "failed");
  });
});

describe("ProviderApiError", () => {
  it("says that the reply was lost unless the provider turned the request away", () => {
    for (const status of [401, 402, 429, 503, 529]) {
      assert.equal(classifyDirectError(api(status), remote).replyLost, undefined, String(status));
    }
    for (const status of [408, 500, 502, 504]) {
      assert.equal(classifyDirectError(api(status), remote).replyLost, true, String(status));
    }
  });

  it("tells the worker how to retry through its structural class", () => {
    const at = new Date("2026-03-01T00:00:30.000Z");
    assert.deepEqual(classifyError(api(429, {}, at)), { retryClass: "rate-limited", retryAt: at });
    assert.equal(classifyError(api(503)).retryClass, "transient");
    assert.equal(classifyError(api(401)).retryClass, "fatal");
    assert.equal(classifyError(api(429, { type: "insufficient_quota" })).retryClass, "fatal");
    assert.equal(classifyError(api(500, {}, undefined, true)).retryClass, "fatal");
    assert.equal(classifyError(new ProviderConnectionError("ECONNRESET")).retryClass, "transient");
    assert.equal(classifyError(new ProviderProtocolError("x")).retryClass, "fatal");
  });

  it("redacts and bounds what the provider said", () => {
    const secretLooking = `authorization: bearer ${"k9".repeat(12)}`;
    const error = api(400, {
      type: "invalid_request_error",
      message: secretLooking + "x".repeat(900),
    });
    assert.ok(!error.message.includes("k9k9"));
    assert.ok(error.message.includes("[REDACTED:"));
    assert.ok(error.message.length < 400);
    assert.match(error.message, /^HTTP 400: invalid_request_error: /u);
  });
});

describe("parseRetryAfter", () => {
  const now = new Date("2026-03-01T00:00:00.000Z");

  it("reads seconds and HTTP dates", () => {
    assert.deepEqual(parseRetryAfter("30", now), new Date("2026-03-01T00:00:30.000Z"));
    assert.deepEqual(parseRetryAfter(" 1.5 ", now), new Date("2026-03-01T00:00:01.500Z"));
    assert.deepEqual(
      parseRetryAfter("Sun, 01 Mar 2026 00:02:00 GMT", now),
      new Date("2026-03-01T00:02:00.000Z"),
    );
  });

  it("ignores a missing or malformed value", () => {
    assert.equal(parseRetryAfter(null, now), undefined);
    assert.equal(parseRetryAfter("soon", now), undefined);
    assert.equal(parseRetryAfter("-5", now), undefined);
  });
});

describe("readErrorBody", () => {
  it("reads the OpenAI shape", () => {
    const raw = JSON.stringify({
      error: { message: "slow down", type: "rate_limit_error", code: "slow_down", param: null },
    });
    assert.deepEqual(readErrorBody(raw), {
      type: "rate_limit_error",
      code: "slow_down",
      message: "slow down",
    });
  });

  it("reads the Anthropic shape, preferring the detailed error code", () => {
    const raw = JSON.stringify({
      type: "error",
      error: {
        type: "rate_limit_error",
        message: "limit reached",
        details: { error_code: "enforced_spend_limit_reached" },
      },
      request_id: "req_invented",
    });
    assert.deepEqual(readErrorBody(raw), {
      type: "rate_limit_error",
      code: "enforced_spend_limit_reached",
      message: "limit reached",
    });
  });

  it("reads a bare string error, plain text and an empty body", () => {
    assert.deepEqual(readErrorBody('{"error":"model not found"}'), { message: "model not found" });
    assert.deepEqual(readErrorBody("Bad Gateway\r\n"), { message: "Bad Gateway" });
    assert.deepEqual(readErrorBody(""), {});
    assert.deepEqual(readErrorBody("[1,2]"), {});
  });
});

describe("systemErrorCode", () => {
  it("finds the code in a cause chain or an aggregate", () => {
    const refused = Object.assign(new Error("connect failed"), { code: "ECONNREFUSED" });
    assert.equal(
      systemErrorCode(new TypeError("fetch failed", { cause: refused })),
      "ECONNREFUSED",
    );
    const aggregate = new AggregateError([refused], "all attempts failed");
    assert.equal(
      systemErrorCode(new TypeError("fetch failed", { cause: aggregate })),
      "ECONNREFUSED",
    );
    assert.equal(systemErrorCode(new TypeError("fetch failed")), undefined);
  });
});

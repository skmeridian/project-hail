import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  checkedResponse,
  lowerCaseHeaders,
  resolveMaxBodyBytes,
  stripPathPrefix,
} from "../../src/deploy/shared.js";
import { DEFAULT_MAX_BODY_BYTES } from "../../src/deploy/types.js";

describe("stripPathPrefix", () => {
  it("removes a whole leading prefix, with or without slashes in the option", () => {
    for (const prefix of ["api", "/api", "/api/", "api/"]) {
      assert.equal(stripPathPrefix("/api/webhook/github", prefix), "/webhook/github");
      assert.equal(stripPathPrefix("/api", prefix), "/");
    }
    assert.equal(stripPathPrefix("/prod/v1/health", "/prod/v1"), "/health");
  });

  it("leaves other paths alone, including look-alike prefixes", () => {
    assert.equal(stripPathPrefix("/apix/webhook/github", "/api"), "/apix/webhook/github");
    assert.equal(stripPathPrefix("/webhook/github", "/api"), "/webhook/github");
    assert.equal(stripPathPrefix("/webhook/github", undefined), "/webhook/github");
    assert.equal(stripPathPrefix("/webhook/github", "/"), "/webhook/github");
    assert.equal(stripPathPrefix("/webhook/github", ""), "/webhook/github");
  });
});

describe("lowerCaseHeaders", () => {
  it("lower-cases names, joins case-duplicates and drops non-string values", () => {
    const headers = lowerCaseHeaders([
      ["X-Hub-Signature-256", "sha256=00"],
      ["Accept", "a"],
      ["accept", "b"],
      ["x-missing", undefined],
      ["x-number", 5],
    ]);
    assert.deepEqual({ ...headers }, { "x-hub-signature-256": "sha256=00", accept: "a, b" });
  });

  it("stores a header named __proto__ as data", () => {
    const headers = lowerCaseHeaders([["__proto__", "polluted"]]);
    assert.equal(Object.getPrototypeOf(headers), null);
    assert.deepEqual(Object.keys(headers), ["__proto__"]);
    assert.equal(({} as Record<string, unknown>)["polluted"], undefined);
  });
});

describe("resolveMaxBodyBytes", () => {
  it("falls back to the default instead of disabling the cap", () => {
    assert.equal(resolveMaxBodyBytes({}), DEFAULT_MAX_BODY_BYTES);
    assert.equal(
      resolveMaxBodyBytes({ maxBodyBytes: Number.POSITIVE_INFINITY }),
      DEFAULT_MAX_BODY_BYTES,
    );
    assert.equal(resolveMaxBodyBytes({ maxBodyBytes: Number.NaN }), DEFAULT_MAX_BODY_BYTES);
    assert.equal(resolveMaxBodyBytes({ maxBodyBytes: -1 }), DEFAULT_MAX_BODY_BYTES);
    assert.equal(resolveMaxBodyBytes({ maxBodyBytes: 10.9 }), 10);
    assert.equal(resolveMaxBodyBytes({ maxBodyBytes: 0 }), 0);
  });
});

describe("checkedResponse", () => {
  it("replaces an impossible status with a 500", () => {
    for (const status of [0, 99, 600, 200.5, Number.NaN]) {
      const checked = checkedResponse({ status, headers: { "x-leak": "1" }, body: "secret" });
      assert.equal(checked.status, 500);
      assert.equal(checked.body, "internal error\n");
      assert.equal(checked.headers["x-leak"], undefined);
    }
    const fine = { status: 204, headers: {}, body: "" };
    assert.equal(checkedResponse(fine), fine);
  });
});

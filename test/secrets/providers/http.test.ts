import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  cachedTokenSource,
  codeForStatus,
  Secret,
  SecretError,
  secretTokenSource,
} from "../../../src/secrets/index.js";
import type { SecretFetch } from "../../../src/secrets/index.js";
import {
  readTokenAnswer,
  secretHttp,
  withTokenRetry,
} from "../../../src/secrets/providers/http.js";
import { FakeClock } from "../../fakes/clock.js";
import { FakeTokens, ScriptedFetch } from "../../fakes/secretFetch.js";
import { inventedValue } from "../../fakes/secrets.js";

const token = inventedValue("http-token");

describe("secretHttp", () => {
  it("accepts the global fetch as its boundary", () => {
    const boundary: SecretFetch = fetch;
    assert.equal(typeof boundary, "function");
  });

  it("refuses redirects and parses a JSON answer", async () => {
    const http = new ScriptedFetch({ status: 200, json: { a: 1 }, headers: { "X-Thing": "v" } });
    const response = await secretHttp(
      http.fetch,
      { method: "GET", url: "https://secrets.example.net/x", headers: { authorization: token } },
      "s",
      "the service",
    );
    assert.deepEqual(response.json, { a: 1 });
    assert.equal(response.header("x-thing"), "v");
    assert.equal(http.only.redirect, "error");
  });

  it("turns a network failure into an error that quotes nothing", async () => {
    const http = new ScriptedFetch(
      new Error(`connect failed for https://h.example.net/?key=${token}`),
    );
    await assert.rejects(
      secretHttp(
        http.fetch,
        { method: "GET", url: "https://h.example.net/", headers: {} },
        "s",
        "the service",
      ),
      (error) => {
        assert.ok(error instanceof SecretError);
        assert.equal(error.code, "unavailable");
        assert.equal(error.retryClass, "transient");
        assert.equal(error.cause, undefined);
        assert.equal(error.message, "secret 's': the service could not be reached");
        return true;
      },
    );
  });

  it("leaves a body that is not JSON undefined and refuses an oversized one", async () => {
    const http = new ScriptedFetch(
      { status: 502, text: "<html>bad gateway</html>" },
      { status: 200, text: "x".repeat(1_048_577) },
    );
    const request = { method: "GET" as const, url: "https://h.example.net/", headers: {} };
    assert.equal((await secretHttp(http.fetch, request, "s", "the service")).json, undefined);
    await assert.rejects(secretHttp(http.fetch, request, "s", "the service"), /oversized answer/u);
  });

  it("maps statuses to error codes", () => {
    assert.deepEqual([400, 401, 403, 404, 408, 429, 500, 503].map(codeForStatus), [
      "invalid",
      "access-denied",
      "access-denied",
      "not-found",
      "unavailable",
      "unavailable",
      "unavailable",
      "unavailable",
    ]);
  });
});

describe("cachedTokenSource", () => {
  it("renews a token shortly before it expires and registers each one", async () => {
    const clock = new FakeClock();
    const seen: string[] = [];
    let issued = 0;
    const source = cachedTokenSource(
      () => {
        issued += 1;
        return Promise.resolve({
          token: new Secret(`${token}-${String(issued)}`),
          expiresAt: new Date(clock.now().getTime() + 600_000),
        });
      },
      { now: () => clock.now(), onResolved: (value) => seen.push(value) },
    );
    const [a, b] = await Promise.all([source.get(), source.get()]);
    assert.equal(a, b);
    assert.equal(issued, 1);
    clock.advance(539_999);
    assert.equal((await source.get()).reveal(), `${token}-1`);
    clock.advance(1);
    assert.equal((await source.get()).reveal(), `${token}-2`);
    source.invalidate();
    assert.equal((await source.get()).reveal(), `${token}-3`);
    assert.deepEqual(seen, [`${token}-1`, `${token}-2`, `${token}-3`]);
  });

  it("caches nothing when the request fails", async () => {
    const clock = new FakeClock();
    let calls = 0;
    const source = cachedTokenSource(
      () => {
        calls += 1;
        return calls === 1
          ? Promise.reject(new SecretError("unavailable", "down"))
          : Promise.resolve({ token: new Secret(token) });
      },
      { now: () => clock.now() },
    );
    await assert.rejects(source.get(), SecretError);
    assert.equal((await source.get()).reveal(), token);
    clock.advance(299_999);
    await source.get();
    assert.equal(calls, 2);
    clock.advance(1);
    await source.get();
    assert.equal(calls, 3);
  });
});

describe("withTokenRetry", () => {
  const ok = { status: 200, json: undefined, header: () => null };
  const denied = { status: 401, json: undefined, header: () => null };

  it("retries once with a new token after a rejection", async () => {
    const tokens = new FakeTokens("old", "new");
    const used: string[] = [];
    const response = await withTokenRetry(tokens, (secret) => {
      used.push(secret.reveal());
      return Promise.resolve(secret.reveal() === "old" ? denied : ok);
    });
    assert.equal(response.status, 200);
    assert.deepEqual(used, ["old", "new"]);
    assert.equal(tokens.invalidations, 1);
  });

  it("does not repeat the same token and never retries twice", async () => {
    const same = new FakeTokens("only");
    let calls = 0;
    const first = await withTokenRetry(same, () => {
      calls += 1;
      return Promise.resolve(denied);
    });
    assert.equal(first.status, 401);
    assert.equal(calls, 1);

    const rotating = new FakeTokens("old", "new");
    calls = 0;
    const second = await withTokenRetry(rotating, () => {
      calls += 1;
      return Promise.resolve(denied);
    });
    assert.equal(second.status, 401);
    assert.equal(calls, 2);
  });
});

describe("token helpers", () => {
  it("reads lifetimes given as numbers or numeric strings", () => {
    const now = new Date("2026-01-01T00:00:00.000Z");
    assert.deepEqual(
      readTokenAnswer({ access_token: token, expires_in: 60 }, now)?.expiresAt,
      new Date("2026-01-01T00:01:00.000Z"),
    );
    assert.deepEqual(
      readTokenAnswer({ access_token: token, expires_in: "120" }, now)?.expiresAt,
      new Date("2026-01-01T00:02:00.000Z"),
    );
    assert.deepEqual(
      readTokenAnswer({ access_token: token, expires_on: "1767225900" }, now)?.expiresAt,
      new Date(1_767_225_900_000),
    );
    assert.equal(readTokenAnswer({ access_token: token }, now)?.expiresAt, undefined);
    assert.equal(readTokenAnswer({ access_token: "" }, now), null);
    assert.equal(readTokenAnswer("nope", now), null);
  });

  it("backs a token source with a declared secret", async () => {
    const invalidated: string[] = [];
    const source = secretTokenSource(
      {
        get: (name) => Promise.resolve(new Secret(`${name}:${token}`)),
        invalidate: (name) => invalidated.push(name),
      },
      "vault_token",
    );
    assert.equal((await source.get()).reveal(), `vault_token:${token}`);
    source.invalidate();
    assert.deepEqual(invalidated, ["vault_token"]);
  });
});

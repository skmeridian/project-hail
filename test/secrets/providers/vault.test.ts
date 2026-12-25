import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createVaultProvider, parseVaultLocator } from "../../../src/secrets/index.js";
import { FakeTokens, ScriptedFetch } from "../../fakes/secretFetch.js";
import { inventedValue } from "../../fakes/secrets.js";
import { assertRedirectsRefused, assertSilent, failure, reveal } from "./helpers.js";

const value = inventedValue("vault-value");
const token = inventedValue("vault-token");
const address = "https://vault.example.net:8200/";
const answer = {
  status: 200,
  json: { data: { data: { token: value, count: 3 }, metadata: { version: 2, destroyed: false } } },
};

describe("vault provider", () => {
  it("parses locators", () => {
    assert.deepEqual(parseVaultLocator("kv/hail/forge#token"), {
      mount: "kv",
      path: "hail/forge",
      field: "token",
    });
    assert.deepEqual(parseVaultLocator("kv/a?version=4#f"), {
      mount: "kv",
      path: "a",
      field: "f",
      version: 4,
    });
    for (const bad of [
      "kv/a",
      "kv#f",
      "/a#f",
      "kv/a#",
      "kv/../a#f",
      "kv/a?version=0#f",
      "kv/a?v=1#f",
    ]) {
      assert.equal(parseVaultLocator(bad), null, bad);
    }
  });

  it("reads one field of a KV v2 secret with the documented request", async () => {
    const http = new ScriptedFetch(answer);
    const provider = createVaultProvider({
      fetch: http.fetch,
      address,
      token: new FakeTokens(token),
      namespace: "team-a",
    });
    assert.equal(provider.experimental, true);
    assert.equal(await reveal(provider, "vault:kv/hail/forge main?version=2#token"), value);
    assert.equal(http.only.method, "GET");
    assert.equal(
      http.only.url,
      "https://vault.example.net:8200/v1/kv/data/hail/forge%20main?version=2",
    );
    assert.equal(http.only.headers["x-vault-token"], token);
    assert.equal(http.only.headers["x-vault-namespace"], "team-a");
    assertRedirectsRefused(http);
  });

  it("gets a new token once after a 403 and succeeds", async () => {
    const http = new ScriptedFetch(
      { status: 403, json: { errors: ["permission denied"] } },
      answer,
    );
    const tokens = new FakeTokens(token, `${token}2`);
    const provider = createVaultProvider({ fetch: http.fetch, address, token: tokens });
    assert.equal(await reveal(provider, "vault:kv/a#token"), value);
    assert.deepEqual(
      http.requests.map((request) => request.headers["x-vault-token"]),
      [token, `${token}2`],
    );
  });

  it("maps failures and never quotes the body or the token", async () => {
    const leak = inventedValue("vault-body");
    const cases: [number, string][] = [
      [403, "access-denied"],
      [404, "not-found"],
      [429, "unavailable"],
      [473, "unavailable"],
      [503, "unavailable"],
      [400, "invalid"],
    ];
    for (const [status, code] of cases) {
      const http = new ScriptedFetch({ status, json: { errors: [leak] } });
      const provider = createVaultProvider({
        fetch: http.fetch,
        address,
        token: new FakeTokens(token),
      });
      const error = await failure(provider, "vault:kv/a#token");
      assert.equal(error.code, code, String(status));
      assertSilent(error, leak, token);
    }
  });

  it("treats missing data or a missing field as not found, and a non-string as invalid", async () => {
    const run = async (json: unknown, source: string): Promise<string> => {
      const http = new ScriptedFetch({ status: 200, json });
      const provider = createVaultProvider({
        fetch: http.fetch,
        address,
        token: new FakeTokens(token),
      });
      return (await failure(provider, source)).code;
    };
    assert.equal(
      await run({ data: { data: null, metadata: { deletion_time: "x" } } }, "vault:kv/a#token"),
      "not-found",
    );
    assert.equal(await run(answer.json, "vault:kv/a#absent"), "not-found");
    assert.equal(await run(answer.json, "vault:kv/a#count"), "invalid");
    assert.equal(await run(answer.json, "vault:kv/a#toString"), "not-found");
  });

  it("refuses a malformed source and a plain-http address without calling out", async () => {
    const http = new ScriptedFetch();
    const tokens = new FakeTokens(token);
    assert.equal(
      (
        await failure(
          createVaultProvider({ fetch: http.fetch, address, token: tokens }),
          "vault:kv",
        )
      ).code,
      "invalid",
    );
    const insecure = createVaultProvider({
      fetch: http.fetch,
      address: "http://vault.example.net",
      token: tokens,
    });
    assert.match((await failure(insecure, "vault:kv/a#f")).message, /must use https/u);
    assert.equal(http.requests.length, 0);
    assert.equal(tokens.gets, 0);
  });

  it("allows http only when asked to", async () => {
    const http = new ScriptedFetch(answer);
    const provider = createVaultProvider({
      fetch: http.fetch,
      address: "http://127.0.0.1:8200",
      token: new FakeTokens(token),
      allowInsecure: true,
    });
    assert.equal(await reveal(provider, "vault:kv/a#token"), value);
  });
});

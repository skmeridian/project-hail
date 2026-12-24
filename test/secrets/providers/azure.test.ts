import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  azureClientCredentialsToken,
  azureManagedIdentityToken,
  createAzureKeyVaultProvider,
  Secret,
  SecretError,
} from "../../../src/secrets/index.js";
import { FakeClock } from "../../fakes/clock.js";
import { FakeTokens, ScriptedFetch } from "../../fakes/secretFetch.js";
import { inventedValue } from "../../fakes/secrets.js";
import { assertRedirectsRefused, assertSilent, failure, reveal } from "./helpers.js";

const value = inventedValue("azure-value");
const token = inventedValue("azure-token", 60);

describe("azure-kv provider", () => {
  it("reads the latest or a named version with a bearer token", async () => {
    const http = new ScriptedFetch(
      {
        status: 200,
        json: {
          value,
          id: "https://hail-vault.vault.azure.net/secrets/forge/abc",
          attributes: { enabled: true },
        },
      },
      { status: 200, json: { value, attributes: { exp: 1_800_000_000 } } },
    );
    const provider = createAzureKeyVaultProvider({
      fetch: http.fetch,
      token: new FakeTokens(token),
    });
    assert.equal(provider.experimental, true);
    assert.equal(await reveal(provider, "azure-kv:hail-vault/forge"), value);
    assert.equal(
      http.requests[0]?.url,
      "https://hail-vault.vault.azure.net/secrets/forge?api-version=2025-07-01",
    );
    assert.equal(http.requests[0]?.headers["authorization"], `Bearer ${token}`);
    const [declaration] = [
      {
        name: "s",
        source: "azure-kv:hail-vault/forge/0a1b2c",
        scheme: "azure-kv",
        locator: "hail-vault/forge/0a1b2c",
      },
    ];
    const provided = await provider.resolve({ declaration });
    assert.equal(
      http.requests[1]?.url,
      "https://hail-vault.vault.azure.net/secrets/forge/0a1b2c?api-version=2025-07-01",
    );
    assert.deepEqual(provided.expiresAt, new Date(1_800_000_000_000));
    assertRedirectsRefused(http);
  });

  it("cannot be pointed at another host by the source", async () => {
    const http = new ScriptedFetch();
    const tokens = new FakeTokens(token);
    const provider = createAzureKeyVaultProvider({ fetch: http.fetch, token: tokens });
    for (const source of [
      "azure-kv:evil.example.net#/forge",
      "azure-kv:a.b/forge",
      "azure-kv:vault@host/forge",
      "azure-kv:hail-vault",
      "azure-kv:hail-vault/forge/v1/extra",
      "azure-kv:hail-vault/for ge",
      "azure-kv:ab/forge",
    ]) {
      assert.equal((await failure(provider, source)).code, "invalid", source);
    }
    assert.equal(http.requests.length, 0);
    assert.equal(tokens.gets, 0);
  });

  it("gets a new token once after a 401, then maps failures without quoting the body", async () => {
    const leak = inventedValue("azure-body");
    const retried = new ScriptedFetch(
      { status: 401, json: { error: { code: "Unauthorized" } } },
      { status: 200, json: { value } },
    );
    const provider = createAzureKeyVaultProvider({
      fetch: retried.fetch,
      token: new FakeTokens(token, `${token}2`),
    });
    assert.equal(await reveal(provider, "azure-kv:hail-vault/forge"), value);
    assert.equal(retried.requests[1]?.headers["authorization"], `Bearer ${token}2`);

    for (const [status, code] of [
      [403, "access-denied"],
      [404, "not-found"],
      [429, "unavailable"],
      [500, "unavailable"],
    ] as const) {
      const http = new ScriptedFetch({ status, json: { error: { code: "X", message: leak } } });
      const error = await failure(
        createAzureKeyVaultProvider({ fetch: http.fetch, token: new FakeTokens(token) }),
        "azure-kv:hail-vault/forge",
      );
      assert.equal(error.code, code);
      assertSilent(error, leak, token);
    }
    const empty = new ScriptedFetch({ status: 200, json: { id: "x" } });
    assert.equal(
      (
        await failure(
          createAzureKeyVaultProvider({ fetch: empty.fetch, token: new FakeTokens(token) }),
          "azure-kv:hail-vault/forge",
        )
      ).code,
      "invalid",
    );
  });
});

describe("azure token sources", () => {
  const clock = new FakeClock();
  const now = (): Date => clock.now();

  it("requests a client-credentials token with the documented form", async () => {
    const clientSecret = `${inventedValue("azure-client")}+/&=`;
    const http = new ScriptedFetch({
      status: 200,
      json: { token_type: "Bearer", expires_in: 3599, access_token: token },
    });
    const registered: string[] = [];
    const source = azureClientCredentialsToken({
      fetch: http.fetch,
      now,
      tenantId: "00000000-0000-0000-0000-000000000001",
      clientId: "00000000-0000-0000-0000-000000000002",
      clientSecret: () => Promise.resolve(new Secret(clientSecret)),
      onResolved: (value) => registered.push(value),
    });
    assert.equal((await source.get()).reveal(), token);
    assert.equal((await source.get()).reveal(), token);
    const request = http.only;
    assert.equal(request.method, "POST");
    assert.equal(
      request.url,
      "https://login.microsoftonline.com/00000000-0000-0000-0000-000000000001/oauth2/v2.0/token",
    );
    assert.equal(request.headers["content-type"], "application/x-www-form-urlencoded");
    assert.deepEqual(Object.fromEntries(new URLSearchParams(request.body)), {
      client_id: "00000000-0000-0000-0000-000000000002",
      scope: "https://vault.azure.net/.default",
      client_secret: clientSecret,
      grant_type: "client_credentials",
    });
    assert.equal(request.url.includes(clientSecret), false);
    assert.deepEqual(registered, [token]);
  });

  it("reports a rejected client secret without quoting the answer", async () => {
    const leak = inventedValue("azure-sts");
    const http = new ScriptedFetch({
      status: 400,
      json: { error: "invalid_client", error_description: leak },
    });
    const source = azureClientCredentialsToken({
      fetch: http.fetch,
      now,
      tenantId: "t",
      clientId: "c",
      clientSecret: () => Promise.resolve(new Secret("x")),
    });
    await assert.rejects(source.get(), (error) => {
      assert.ok(error instanceof SecretError);
      assert.equal(error.code, "access-denied");
      assertSilent(error, leak);
      return true;
    });
  });

  it("asks the instance metadata service on a virtual machine", async () => {
    const http = new ScriptedFetch({
      status: 200,
      json: {
        access_token: token,
        expires_in: "3599",
        expires_on: "1767229199",
        token_type: "Bearer",
      },
    });
    const source = azureManagedIdentityToken({
      fetch: http.fetch,
      now,
      clientId: "00000000-0000-0000-0000-000000000003",
    });
    assert.equal((await source.get()).reveal(), token);
    const url = new URL(http.only.url);
    assert.equal(
      `${url.origin}${url.pathname}`,
      "http://169.254.169.254/metadata/identity/oauth2/token",
    );
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      resource: "https://vault.azure.net",
      client_id: "00000000-0000-0000-0000-000000000003",
      "api-version": "2018-02-01",
    });
    assert.equal(http.only.headers["metadata"], "true");
  });

  it("asks the platform endpoint when one is provided, and treats 'not ready' as retryable", async () => {
    const header = inventedValue("identity-header");
    const http = new ScriptedFetch({
      status: 200,
      json: {
        access_token: token,
        expires_on: "1767229199",
        resource: "https://vault.azure.net",
        token_type: "Bearer",
      },
    });
    const source = azureManagedIdentityToken({
      fetch: http.fetch,
      now,
      identityEndpoint: "http://127.0.0.1:41000/msi/token",
      identityHeader: () => Promise.resolve(new Secret(header)),
    });
    assert.equal((await source.get()).reveal(), token);
    assert.equal(
      http.only.url,
      "http://127.0.0.1:41000/msi/token?resource=https%3A%2F%2Fvault.azure.net&api-version=2019-08-01",
    );
    assert.equal(http.only.headers["x-identity-header"], header);

    const busy = new ScriptedFetch({ status: 410 });
    await assert.rejects(azureManagedIdentityToken({ fetch: busy.fetch, now }).get(), (error) => {
      assert.ok(error instanceof SecretError);
      assert.equal(error.code, "unavailable");
      return true;
    });
  });
});

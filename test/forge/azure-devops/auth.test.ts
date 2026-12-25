import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  DEFAULT_ADO_SCOPE,
  EntraServicePrincipalTokenProvider,
} from "../../../src/forge/azure-devops/auth.js";
import { PatTokenProvider } from "../../../src/forge/azure-devops/auth.js";
import { AdoClient } from "../../../src/forge/azure-devops/client.js";
import { AdoIdentity } from "../../../src/forge/azure-devops/identity.js";
import { HostError } from "../../../src/forge/types.js";
import { BOT, REPO, StubTransport, rejection } from "./support.js";

const SECRET = "an-invented-client-secret";
const TOKEN_URL = /^https:\/\/login\.example\/widgets-tenant\/oauth2\/v2\.0\/token$/u;
const entra = {
  tenantId: "widgets-tenant",
  clientId: "client-1",
  clientSecret: SECRET,
  authorityHost: "https://login.example/",
};

describe("azure devops token providers", () => {
  it("presents an access token as basic credentials with an empty user name", async () => {
    const provider = new PatTokenProvider({
      bot: "invented-bot-value",
      operator: "invented-operator-value",
    });
    assert.deepEqual(await provider.token({}), {
      value: "invented-bot-value",
      scheme: "basic",
      username: "",
    });
    assert.equal((await provider.token({ identity: "operator" })).value, "invented-operator-value");
    assert.throws(() => new PatTokenProvider({ bot: "" }), TypeError);
  });

  it("refuses the operator identity when none is configured", async () => {
    const err = await rejection(
      new PatTokenProvider({ bot: "invented-bot-value" }).token({ identity: "operator" }),
    );
    assert.ok(err instanceof HostError && err.kind === "unsupported");
  });

  it("requests a client-credentials token through the injected transport", async () => {
    const transport = new StubTransport().on("POST", TOKEN_URL, {
      json: { token_type: "Bearer", expires_in: 3600, access_token: "invented-access-value" },
    });
    let now = new Date("2026-03-01T12:00:00Z");
    const provider = new EntraServicePrincipalTokenProvider(entra, transport, () => now);
    const token = await provider.token({});
    assert.deepEqual(token, {
      value: "invented-access-value",
      scheme: "bearer",
      expiresAt: new Date("2026-03-01T13:00:00Z"),
    });
    const request = transport.requests[0];
    assert.equal(request?.headers?.["content-type"], "application/x-www-form-urlencoded");
    assert.deepEqual(Object.fromEntries(new URLSearchParams(String(request?.body))), {
      client_id: "client-1",
      scope: DEFAULT_ADO_SCOPE,
      client_secret: SECRET,
      grant_type: "client_credentials",
    });
    assert.equal(request?.identity, undefined);

    now = new Date("2026-03-01T12:54:00Z");
    await provider.token({});
    assert.equal(transport.requests.length, 1, "a token outside the expiry margin is reused");
    now = new Date("2026-03-01T12:56:00Z");
    await provider.token({});
    assert.equal(transport.requests.length, 2, "a token inside the expiry margin is replaced");
    provider.invalidate();
    await provider.token({});
    assert.equal(transport.requests.length, 3, "an invalidated token is not reused");
  });

  it("shares one token request between concurrent callers", async () => {
    const transport = new StubTransport().on("POST", TOKEN_URL, {
      json: { expires_in: "3600", access_token: "invented-access-value" },
    });
    const provider = new EntraServicePrincipalTokenProvider(entra, transport);
    const [a, b] = await Promise.all([provider.token({}), provider.token({})]);
    assert.equal(a, b);
    assert.equal(transport.requests.length, 1);
  });

  it("fails without leaking the secret or the response when no token comes back", async () => {
    const transport = new StubTransport().on("POST", TOKEN_URL, {
      json: { error: "invalid_client", error_description: `bad ${SECRET}` },
    });
    const provider = new EntraServicePrincipalTokenProvider(entra, transport);
    const err = await rejection(provider.token({}));
    assert.ok(err instanceof HostError && err.kind === "forbidden");
    assert.ok(!err.message.includes(SECRET) && !err.message.includes("invalid_client"));
    const second = await rejection(provider.token({}));
    assert.ok(second instanceof HostError, "a failed request is not cached as a token");
    assert.equal(transport.requests.length, 2);
  });

  it("refuses a tenant that could change the request path, and empty credentials", () => {
    const transport = new StubTransport();
    assert.throws(
      () => new EntraServicePrincipalTokenProvider({ ...entra, tenantId: "a/b" }, transport),
      TypeError,
    );
    assert.throws(
      () => new EntraServicePrincipalTokenProvider({ ...entra, clientSecret: "" }, transport),
      TypeError,
    );
  });
});

describe("azure devops identity", () => {
  const transport = new StubTransport();
  const identity = new AdoIdentity(
    { bot: BOT },
    "unique-name",
    new PatTokenProvider({ bot: "invented-bot-value" }),
    new AdoClient(transport),
  );

  it("recognises the bot by id or sign-in name in any letter case", async () => {
    assert.deepEqual(await identity.whoami(), { login: "hail-bot", id: BOT.id, isBot: true });
    assert.equal(identity.isSelf("HAIL-BOT"), true);
    assert.equal(identity.isSelf(BOT.id.toUpperCase()), true);
    assert.equal(identity.isSelf("alice"), false);
    assert.equal(identity.isSelf(""), false);
    assert.equal(identity.isBotAccount({ login: "hail-bot" }), true);
    assert.equal(identity.isBotAccount({ login: "alice" }), false);
  });

  it("decides a bot account by its id, not its sign-in name, when it carries one", () => {
    // Another account under the bot's sign-in name is not the bot; the bot renamed still is.
    assert.equal(
      identity.isBotAccount({ login: "hail-bot", id: "0ther000-0000-4000-8000-000000000009" }),
      false,
    );
    assert.equal(identity.isBotAccount({ login: "renamed", id: BOT.id.toUpperCase() }), true);
  });

  it("hands git a non-empty user name and reports no budget before any response", async () => {
    assert.deepEqual(await identity.gitCredentials(REPO), {
      username: "hail",
      password: "invented-bot-value",
    });
    assert.deepEqual(await identity.rateBudget(), []);
    assert.equal(transport.requests.length, 0);
  });
});

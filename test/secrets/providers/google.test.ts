import assert from "node:assert/strict";
import { createVerify, generateKeyPairSync } from "node:crypto";
import { describe, it } from "node:test";

import {
  crc32c,
  createGoogleSecretManagerProvider,
  googleMetadataToken,
  googleServiceAccountToken,
  Secret,
  SecretError,
} from "../../../src/secrets/index.js";
import { FakeClock } from "../../fakes/clock.js";
import { FakeTokens, ScriptedFetch } from "../../fakes/secretFetch.js";
import { inventedValue } from "../../fakes/secrets.js";
import { assertRedirectsRefused, assertSilent, failure, reveal } from "./helpers.js";

const value = inventedValue("google-value");
const token = inventedValue("google-token", 60);
const data = Buffer.from(value, "utf8").toString("base64");
const payload = { data, dataCrc32c: String(crc32c(Buffer.from(value, "utf8"))) };

describe("crc32c", () => {
  it("matches the standard check value", () => {
    assert.equal(crc32c(Buffer.from("123456789", "ascii")), 0xe3069283);
    assert.equal(crc32c(new Uint8Array(0)), 0);
  });
});

describe("gcp-sm provider", () => {
  it("accesses the latest version by default and verifies the checksum", async () => {
    const http = new ScriptedFetch({
      status: 200,
      json: { name: "projects/1/secrets/forge/versions/7", payload },
    });
    const provider = createGoogleSecretManagerProvider({
      fetch: http.fetch,
      token: new FakeTokens(token),
    });
    assert.equal(provider.experimental, true);
    assert.equal(await reveal(provider, "gcp-sm:projects/widgets-prod/secrets/forge"), value);
    assert.equal(http.only.method, "GET");
    assert.equal(
      http.only.url,
      "https://secretmanager.googleapis.com/v1/projects/widgets-prod/secrets/forge/versions/latest:access",
    );
    assert.equal(http.only.headers["authorization"], `Bearer ${token}`);
    assertRedirectsRefused(http);
  });

  it("accesses a named version and accepts a payload without a checksum", async () => {
    const http = new ScriptedFetch({ status: 200, json: { payload: { data } } });
    const provider = createGoogleSecretManagerProvider({
      fetch: http.fetch,
      token: new FakeTokens(token),
    });
    assert.equal(await reveal(provider, "gcp-sm:projects/p/secrets/forge/versions/3"), value);
    assert.match(http.only.url, /\/versions\/3:access$/u);
  });

  it("refuses a corrupted payload, a binary payload and a missing payload", async () => {
    const run = async (json: unknown): Promise<SecretError> => {
      const http = new ScriptedFetch({ status: 200, json });
      return failure(
        createGoogleSecretManagerProvider({ fetch: http.fetch, token: new FakeTokens(token) }),
        "gcp-sm:projects/p/secrets/forge",
      );
    };
    const corrupted = await run({ payload: { data, dataCrc32c: "1" } });
    assert.match(corrupted.message, /fails its checksum/u);
    assertSilent(corrupted, value, data);
    assert.match(
      (await run({ payload: { data: Buffer.from([0xff, 0xfe, 0x00]).toString("base64") } }))
        .message,
      /not text/u,
    );
    assert.equal((await run({ name: "x" })).code, "invalid");
  });

  it("validates the resource name before calling out", async () => {
    const http = new ScriptedFetch();
    const provider = createGoogleSecretManagerProvider({
      fetch: http.fetch,
      token: new FakeTokens(token),
    });
    for (const source of [
      "gcp-sm:forge",
      "gcp-sm:projects/p/secrets/",
      "gcp-sm:projects/p/secrets/a/versions/1/extra",
      "gcp-sm:projects/p/secrets/a?alt=x",
      "gcp-sm:projects/p/../secrets/a",
    ]) {
      assert.equal((await failure(provider, source)).code, "invalid", source);
    }
    assert.equal(http.requests.length, 0);
  });

  it("gets a new token once after a 401 and maps other failures silently", async () => {
    const leak = inventedValue("google-body");
    const retried = new ScriptedFetch({ status: 401 }, { status: 200, json: { payload } });
    const provider = createGoogleSecretManagerProvider({
      fetch: retried.fetch,
      token: new FakeTokens(token, `${token}2`),
    });
    assert.equal(await reveal(provider, "gcp-sm:projects/p/secrets/forge"), value);
    assert.equal(retried.requests[1]?.headers["authorization"], `Bearer ${token}2`);
    for (const [status, code] of [
      [403, "access-denied"],
      [404, "not-found"],
      [429, "unavailable"],
      [503, "unavailable"],
    ] as const) {
      const http = new ScriptedFetch({
        status,
        json: { error: { code: status, message: leak, status: "X" } },
      });
      const error = await failure(
        createGoogleSecretManagerProvider({ fetch: http.fetch, token: new FakeTokens(token) }),
        "gcp-sm:projects/p/secrets/forge",
      );
      assert.equal(error.code, code);
      assertSilent(error, leak, token);
    }
  });
});

describe("google token sources", () => {
  const clock = new FakeClock(new Date("2026-01-01T00:00:00.000Z"));
  const now = (): Date => clock.now();

  it("asks the metadata server with the required header", async () => {
    const http = new ScriptedFetch({
      status: 200,
      json: { access_token: token, expires_in: 3599, token_type: "Bearer" },
    });
    const source = googleMetadataToken({ fetch: http.fetch, now });
    assert.equal((await source.get()).reveal(), token);
    assert.equal(
      http.only.url,
      "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token",
    );
    assert.equal(http.only.headers["metadata-flavor"], "Google");
  });

  it("signs a service-account assertion that verifies against the public key", async () => {
    // A throwaway key pair generated for this test run; nothing is read from disk.
    const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const http = new ScriptedFetch({
      status: 200,
      json: { access_token: token, expires_in: 3600, token_type: "Bearer" },
    });
    const source = googleServiceAccountToken({
      fetch: http.fetch,
      now,
      clientEmail: "hail-bot.widgets-prod.invalid",
      keyId: "key-1",
      privateKey: () => Promise.resolve(new Secret(pem)),
    });
    assert.equal((await source.get()).reveal(), token);
    const request = http.only;
    assert.equal(request.url, "https://oauth2.googleapis.com/token");
    assert.equal(request.headers["content-type"], "application/x-www-form-urlencoded");
    const form = new URLSearchParams(request.body);
    assert.equal(form.get("grant_type"), "urn:ietf:params:oauth:grant-type:jwt-bearer");
    const [header = "", claims = "", signature = ""] = (form.get("assertion") ?? "").split(".");
    const decode = (part: string): unknown =>
      JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
    assert.deepEqual(decode(header), { alg: "RS256", typ: "JWT", kid: "key-1" });
    assert.deepEqual(decode(claims), {
      iss: "hail-bot.widgets-prod.invalid",
      scope: "https://www.googleapis.com/auth/cloud-platform",
      aud: "https://oauth2.googleapis.com/token",
      iat: 1_767_225_600,
      exp: 1_767_229_200,
    });
    const verified = createVerify("RSA-SHA256")
      .update(`${header}.${claims}`)
      .verify(pair.publicKey, signature, "base64url");
    assert.equal(verified, true);
    assert.equal((request.body ?? "").includes("PRIVATE"), false);
  });

  it("reports an unusable key and a refused exchange without detail", async () => {
    const junk = inventedValue("not-a-key", 80);
    const none = new ScriptedFetch();
    await assert.rejects(
      googleServiceAccountToken({
        fetch: none.fetch,
        now,
        clientEmail: "x",
        privateKey: () => Promise.resolve(new Secret(junk)),
      }).get(),
      (error) => {
        assert.ok(error instanceof SecretError);
        assert.equal(error.code, "invalid");
        assertSilent(error, junk);
        return true;
      },
    );
    assert.equal(none.requests.length, 0);
    const refused = new ScriptedFetch({ status: 400, json: { error: "invalid_grant" } });
    await assert.rejects(googleMetadataToken({ fetch: refused.fetch, now }).get(), (error) => {
      assert.ok(error instanceof SecretError);
      assert.equal(error.code, "access-denied");
      return true;
    });
  });
});

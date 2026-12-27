import assert from "node:assert/strict";
import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { describe, it } from "node:test";

import {
  AppJwtProvider,
  GitHubAppTokens,
  GitHubPatTokens,
} from "../../../src/forge/github/auth.js";
import { GITHUB_API_VERSION, createAppJwt } from "../../../src/forge/github/auth.js";
import { createGitHubAppTokens, parseAppPrivateKey } from "../../../src/forge/github/auth.js";
import { GITHUB_TOKEN_PERMISSIONS, splitGitHubSlug } from "../../../src/forge/github/auth.js";
import { HostError, isHostError } from "../../../src/forge/types.js";
import type { HttpRequest, HttpResponse, HttpTransport } from "../../../src/forge/types.js";
import { verifyGitHubReads } from "../../../src/forge/github/verify.js";
import { MemoryLogger } from "../../fakes/logger.js";
import { setup } from "./hostSetup.js";
import { StubFetch, SteppingClock } from "../stubFetch.js";

// Keys are generated for each test run and never stored: no key material belongs in the repository.
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pkcs8 = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const pkcs1 = privateKey.export({ type: "pkcs1", format: "pem" }).toString();

const repo = { forgeId: "main", slug: "octo-org/widgets" };
const start = new Date("2026-01-01T00:00:00Z");
const HOUR = 3_600_000;

function decode(jwt: string): {
  header: unknown;
  payload: Record<string, unknown>;
  valid: boolean;
} {
  const [header = "", payload = "", signature = ""] = jwt.split(".");
  const json = (part: string): unknown =>
    JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
  return {
    header: json(header),
    payload: json(payload) as Record<string, unknown>,
    valid: verify(
      "RSA-SHA256",
      Buffer.from(`${header}.${payload}`),
      publicKey,
      Buffer.from(signature, "base64url"),
    ),
  };
}

describe("createAppJwt", () => {
  it("signs RS256 with back-dated iat, bounded exp and the issuer", () => {
    const { jwt, expiresAt } = createAppJwt({ issuer: "Iv1.fictional", privateKey, now: start });
    const { header, payload, valid } = decode(jwt);
    const nowSeconds = start.getTime() / 1000;
    assert.equal(valid, true, "the signature verifies with the public key");
    assert.deepEqual(header, { alg: "RS256", typ: "JWT" });
    assert.deepEqual(payload, {
      iat: nowSeconds - 60,
      exp: nowSeconds + 540,
      iss: "Iv1.fictional",
    });
    assert.equal(expiresAt.getTime(), (nowSeconds + 540) * 1000);
    assert.equal(/[+/=]/u.test(jwt), false, "base64url without padding");
  });

  it("never asks for more than the ten minutes the forge allows", () => {
    const { jwt } = createAppJwt({
      issuer: "12345",
      privateKey,
      now: start,
      lifetimeSeconds: 86_400,
    });
    const { payload } = decode(jwt);
    assert.equal(payload["exp"], start.getTime() / 1000 + 600);
  });
});

describe("parseAppPrivateKey", () => {
  it("accepts both PEM encodings and newlines escaped by an environment file", () => {
    for (const pem of [pkcs8, pkcs1, pkcs1.replace(/\n/gu, "\\n")]) {
      const key: KeyObject = parseAppPrivateKey(pem);
      assert.deepEqual(
        createPublicKey(key).export({ type: "spki", format: "der" }),
        publicKey.export({ type: "spki", format: "der" }),
      );
    }
  });

  it("rejects a bad or non-RSA key without echoing what it was given", () => {
    const garbage = "not-a-key-but-still-private-material";
    assert.throws(
      () => parseAppPrivateKey(garbage),
      (err) => err instanceof Error && !err.message.includes(garbage) && err.cause === undefined,
    );
    const ec = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey;
    assert.throws(
      () => parseAppPrivateKey(ec.export({ type: "pkcs8", format: "pem" }).toString()),
      /RSA/u,
    );
  });
});

describe("AppJwtProvider", () => {
  it("reuses a JWT until shortly before it expires, then signs a new one", async () => {
    const clock = new SteppingClock(start);
    const provider = new AppJwtProvider({ issuer: "Iv1.fictional", privateKey: pkcs8, clock });
    const first = await provider.token();
    assert.equal(first.scheme, "bearer");
    clock.advance(479_000);
    assert.equal((await provider.token()).value, first.value);
    clock.advance(2_000);
    const second = await provider.token();
    assert.notEqual(second.value, first.value);
    assert.equal(decode(second.value).valid, true);
    provider.invalidate();
    clock.advance(1_000);
    assert.notEqual((await provider.token()).value, second.value);
  });

  it("refuses an empty issuer", () => {
    const clock = new SteppingClock(start);
    assert.throws(() => new AppJwtProvider({ issuer: " ", privateKey, clock }));
  });
});

/** An app-level transport stub: answers the installation lookup and counts token creations. */
function appStub(
  clock: SteppingClock,
  options: { lifetimeMs?: number; granted?: () => unknown } = {},
) {
  const requests: HttpRequest[] = [];
  let created = 0;
  let failLookup: Error | null = null;
  const respond = (json: unknown, status = 200): HttpResponse => ({
    status,
    headers: {},
    json,
    text: "",
    notModified: false,
  });
  const app: HttpTransport = {
    request(request) {
      requests.push(request);
      if (request.method === "GET") {
        if (failLookup !== null) return Promise.reject(failLookup);
        return Promise.resolve(
          respond({ id: 4242, app_slug: "hail-bot", permissions: options.granted?.() }),
        );
      }
      created += 1;
      const expires = new Date(clock.now().getTime() + (options.lifetimeMs ?? HOUR));
      return Promise.resolve(
        respond(
          {
            token: `installation-credential-${String(created)}`,
            expires_at: expires.toISOString(),
          },
          201,
        ),
      );
    },
  };
  return {
    app,
    requests,
    created: () => created,
    failLookupWith: (error: Error | null) => {
      failLookup = error;
    },
  };
}

describe("GitHubAppTokens", () => {
  it("says that the app may write contents only when the installation grants it now", async () => {
    const clock = new SteppingClock(start);
    let granted: unknown = { contents: "read", metadata: "read" };
    const stub = appStub(clock, { granted: () => granted });
    const tokens = new GitHubAppTokens({ app: stub.app, clock });
    await tokens.token({ repo });
    assert.equal(await tokens.mayWriteContents(repo), false);
    granted = { contents: "write", metadata: "read" };
    assert.equal(await tokens.mayWriteContents(repo), true, "an answer from before is not kept");
    for (const odd of [undefined, null, "write", {}, { contents: true }]) {
      granted = odd;
      assert.equal(await tokens.mayWriteContents(repo), false, JSON.stringify(odd));
    }
    assert.equal(stub.created(), 1, "no token is created to find it out");
    const gone = new HostError("not_found", "gone", 404);
    stub.failLookupWith(gone);
    await assert.rejects(tokens.mayWriteContents(repo), gone);
  });

  it("looks up the installation, then creates a token limited to the repository", async () => {
    const clock = new SteppingClock(start);
    const stub = appStub(clock);
    const tokens = new GitHubAppTokens({ app: stub.app, clock });
    const token = await tokens.token({ repo });
    assert.deepEqual(token, {
      value: "installation-credential-1",
      scheme: "bearer",
      expiresAt: new Date(start.getTime() + HOUR),
    });
    assert.deepEqual(stub.requests, [
      { method: "GET", path: "/repos/octo-org/widgets/installation" },
      {
        method: "POST",
        path: "/app/installations/4242/access_tokens",
        body: { repositories: ["widgets"], permissions: GITHUB_TOKEN_PERMISSIONS.read },
      },
    ]);
  });

  it("hands out a read-only token by default and a writing one only when asked", async () => {
    const clock = new SteppingClock(start);
    const stub = appStub(clock);
    const tokens = new GitHubAppTokens({ app: stub.app, clock });
    await tokens.token({ repo });
    await tokens.forUse("write").token({ repo });
    const asked = stub.requests
      .filter((request) => request.method === "POST")
      .map((request) => (request.body as { permissions: unknown }).permissions);
    assert.deepEqual(asked, [GITHUB_TOKEN_PERMISSIONS.read, GITHUB_TOKEN_PERMISSIONS.write]);
    assert.equal(
      Object.values(GITHUB_TOKEN_PERMISSIONS.read).every((level) => level === "read"),
      true,
    );
  });

  it("answers who the App is when the repository is named, as the verification does", async () => {
    const clock = new SteppingClock(start);
    const tokens = new GitHubAppTokens({ app: appStub(clock).app, clock });
    const { host } = setup("app", {
      transport: {
        request: async (request) => {
          await tokens.token(request);
          const viewer = { __typename: "Bot", login: "hail-bot", databaseId: 9001 };
          const json = { data: { viewer } };
          return { status: 200, headers: {}, notModified: false, text: "", json };
        },
      },
    });
    const rows = await verifyGitHubReads(host, repo);
    const row = rows.find(({ capability }) => capability === "identity.whoami");
    assert.deepEqual([row?.result, row?.detail], ["pass", "bot account"]);
    await assert.rejects(host.identity.whoami(), /always for a repository/u);
  });

  it("creates an installation-wide token only when configured to", async () => {
    const clock = new SteppingClock(start);
    const stub = appStub(clock);
    await new GitHubAppTokens({ app: stub.app, clock, scope: "installation" }).token({ repo });
    assert.deepEqual(stub.requests[1]?.body, { permissions: GITHUB_TOKEN_PERMISSIONS.read });
  });

  it("reuses a token until the expiry margin, then replaces it without a new lookup", async () => {
    const clock = new SteppingClock(start);
    const stub = appStub(clock);
    const tokens = new GitHubAppTokens({ app: stub.app, clock, marginSeconds: 300 });
    const first = await tokens.token({ repo });
    clock.advance(HOUR - 301_000);
    assert.equal(
      (await tokens.token({ repo: { ...repo, slug: "Octo-Org/Widgets" } })).value,
      first.value,
    );
    clock.advance(2_000);
    const second = await tokens.token({ repo });
    assert.equal(second.value, "installation-credential-2");
    assert.equal(stub.requests.filter((request) => request.method === "GET").length, 1);
  });

  it("does not cache a token the forge issued already inside the margin", async () => {
    const clock = new SteppingClock(start);
    const stub = appStub(clock, { lifetimeMs: 60_000 });
    const tokens = new GitHubAppTokens({ app: stub.app, clock });
    await tokens.token({ repo });
    await tokens.token({ repo });
    assert.equal(stub.created(), 2);
  });

  it("shares one creation between concurrent callers and keeps repositories apart", async () => {
    const clock = new SteppingClock(start);
    const stub = appStub(clock);
    const tokens = new GitHubAppTokens({ app: stub.app, clock });
    const other = { forgeId: "main", slug: "octo-org/gadgets" };
    const got = await Promise.all([
      tokens.token({ repo }),
      tokens.token({ repo }),
      tokens.token({ repo: other }),
    ]);
    assert.equal(got[0].value, got[1].value);
    assert.notEqual(got[2].value, got[0].value);
    assert.equal(stub.created(), 2);
  });

  it("forgets the token and the installation when invalidated", async () => {
    const clock = new SteppingClock(start);
    const stub = appStub(clock);
    const tokens = new GitHubAppTokens({ app: stub.app, clock });
    await tokens.token({ repo });
    tokens.invalidate({ repo });
    assert.equal((await tokens.token({ repo })).value, "installation-credential-2");
    assert.equal(stub.requests.filter((request) => request.method === "GET").length, 2);
  });

  it("discards a token that was being created when the credentials were invalidated", async () => {
    const clock = new SteppingClock(start);
    const releases: (() => void)[] = [];
    const lookups: number[] = [];
    let created = 0;
    const answer = (json: unknown): HttpResponse => ({
      status: 200,
      headers: {},
      json,
      text: "",
      notModified: false,
    });
    const app: HttpTransport = {
      request(request) {
        if (request.method === "GET") {
          lookups.push(lookups.length + 1);
          return Promise.resolve(answer({ id: lookups.length }));
        }
        created += 1;
        const value = `installation-credential-${String(created)} via ${request.path ?? ""}`;
        const json = { token: value, expires_at: new Date(start.getTime() + HOUR).toISOString() };
        // The first creation hangs until the test lets it finish.
        if (created > 1) return Promise.resolve(answer(json));
        return new Promise((resolve) => {
          releases.push(() => {
            resolve(answer(json));
          });
        });
      },
    };
    const tokens = new GitHubAppTokens({ app, clock });
    const early = tokens.token({ repo });
    await new Promise((resolve) => setImmediate(resolve));
    tokens.invalidate({ repo });
    const late = tokens.token({ repo });
    releases[0]?.();
    const expected = "installation-credential-2 via /app/installations/2/access_tokens";
    assert.equal((await late).value, expected, "a caller after the invalidation starts afresh");
    assert.equal(
      (await early).value,
      expected,
      "the caller from before never gets the stale token",
    );
    assert.equal((await tokens.token({ repo })).value, expected, "and it was never cached");
    assert.equal(created, 2);
  });

  it("requests only the permissions of the use, with one token per use", async () => {
    const clock = new SteppingClock(start);
    const stub = appStub(clock);
    const tokens = new GitHubAppTokens({
      app: stub.app,
      clock,
      permissions: { "git-fetch": { contents: "read" } },
    });
    const push = await tokens.forUse("git-push").token({ repo });
    const read = await tokens.forUse("read").token({ repo });
    await tokens.forUse("git-fetch").token({ repo });
    assert.equal((await tokens.forUse("git-push").token({ repo })).value, push.value);
    assert.notEqual(read.value, push.value);
    const bodies = stub.requests.filter((request) => request.method === "POST").map((r) => r.body);
    assert.deepEqual(bodies, [
      { repositories: ["widgets"], permissions: { metadata: "read", contents: "write" } },
      { repositories: ["widgets"], permissions: GITHUB_TOKEN_PERMISSIONS.read },
      { repositories: ["widgets"], permissions: { contents: "read" } },
    ]);
    // Reading which workflow produced a check run needs `actions`; reads never need to write it.
    assert.equal(GITHUB_TOKEN_PERMISSIONS.read["actions"], "read");
    for (const [use, permissions] of Object.entries(GITHUB_TOKEN_PERMISSIONS)) {
      assert.equal("workflows" in permissions, false, `${use} can never change workflow files`);
      const writes = Object.entries(permissions).flatMap(([name, v]) =>
        v === "write" ? name : [],
      );
      // `ci-rerun` and `checks` are asked for only where an operator turned the feature on.
      const only: Readonly<Record<string, readonly string[]>> = {
        ...{ "ci-rerun": ["actions"], checks: ["checks"], "git-push": ["contents"] },
        post: ["issues", "pull_requests"],
      };
      if (use !== "write") assert.deepEqual(writes, only[use] ?? [], use);
      if (use !== "ci-rerun") assert.equal(writes.includes("actions"), false);
    }
    assert.equal(Object.values(GITHUB_TOKEN_PERMISSIONS.read).includes("write"), false);
    tokens.forUse("read").invalidate({ repo });
    assert.notEqual((await tokens.forUse("git-push").token({ repo })).value, push.value);
  });

  it("does not remember a failed installation lookup", async () => {
    const clock = new SteppingClock(start);
    const stub = appStub(clock);
    const tokens = new GitHubAppTokens({ app: stub.app, clock });
    stub.failLookupWith(new HostError("not_found", "the app is not installed", 404));
    await assert.rejects(tokens.token({ repo }), (err) => isHostError(err, "not_found"));
    stub.failLookupWith(null);
    assert.equal((await tokens.token({ repo })).value, "installation-credential-1");
  });

  it("rejects a token response that is not in the documented shape", async () => {
    const clock = new SteppingClock(start);
    for (const json of [
      {},
      { token: "", expires_at: "2026-01-01T01:00:00Z" },
      { token: "t", expires_at: "soon" },
    ]) {
      const app: HttpTransport = {
        request: (request) =>
          Promise.resolve({
            status: 200,
            headers: {},
            json: request.method === "GET" ? { id: 1 } : json,
            text: "",
            notModified: false,
          }),
      };
      await assert.rejects(new GitHubAppTokens({ app, clock }).token({ repo }), (err) =>
        isHostError(err, "validation"),
      );
    }
  });

  it("needs a repository for the bot identity and a two-part slug", async () => {
    const clock = new SteppingClock(start);
    const tokens = new GitHubAppTokens({ app: appStub(clock).app, clock });
    await assert.rejects(tokens.token({}), (err) => isHostError(err, "validation"));
    await assert.rejects(
      tokens.token({ repo: { forgeId: "main", slug: "group/sub/project" } }),
      (err) => isHostError(err, "validation"),
    );
    assert.deepEqual(splitGitHubSlug("octo-org/widgets"), { owner: "octo-org", name: "widgets" });
    assert.throws(() => splitGitHubSlug("widgets"));
  });

  it("uses the operator token for the operator identity and never falls back to the bot", async () => {
    const clock = new SteppingClock(start);
    const stub = appStub(clock);
    let operatorToken: string | undefined = " operator-credential \n";
    const tokens = new GitHubAppTokens({
      app: stub.app,
      clock,
      operatorToken: () => operatorToken,
      operatorTokenSetting: "HAIL_OPERATOR_TOKEN",
    });
    assert.deepEqual(await tokens.token({ repo, identity: "operator" }), {
      value: "operator-credential",
      scheme: "bearer",
    });
    operatorToken = undefined;
    await assert.rejects(tokens.token({ repo, identity: "operator" }), (err) => {
      assert.ok(isHostError(err, "forbidden"));
      assert.match(err.message, /HAIL_OPERATOR_TOKEN/u);
      return true;
    });
    assert.equal(stub.requests.length, 0, "the app was never asked on the operator's behalf");
  });

  it("logs that a token was created without logging the token", async () => {
    const clock = new SteppingClock(start);
    const log = new MemoryLogger();
    const tokens = new GitHubAppTokens({ app: appStub(clock).app, clock, log });
    const token = await tokens.token({ repo });
    assert.deepEqual(log.names(), ["forge.auth.token-created"]);
    assert.equal(JSON.stringify(log.events).includes(token.value), false);
    assert.equal(log.events[0]?.fields["repo"], "octo-org/widgets");
  });
});

describe("createGitHubAppTokens", () => {
  it("authenticates the app-level calls with a verifiable JWT and the documented headers", async () => {
    const clock = new SteppingClock(start);
    const stub = new StubFetch().reply(
      { body: { id: 77 } },
      {
        status: 201,
        body: { token: "installation-credential-9", expires_at: "2026-01-01T01:00:00Z" },
      },
    );
    const tokens = createGitHubAppTokens({
      fetch: stub.fetch,
      clock,
      issuer: "Iv1.fictional",
      privateKey: pkcs1,
    });
    assert.equal((await tokens.token({ repo })).value, "installation-credential-9");
    const [lookup, create] = stub.sent;
    assert.equal(lookup?.method, "GET");
    assert.equal(lookup?.url, "https://api.github.com/repos/octo-org/widgets/installation");
    assert.equal(create?.method, "POST");
    assert.equal(create?.url, "https://api.github.com/app/installations/77/access_tokens");
    assert.deepEqual(JSON.parse(create?.body ?? "null"), {
      repositories: ["widgets"],
      permissions: GITHUB_TOKEN_PERMISSIONS.read,
    });
    for (const sent of [lookup, create]) {
      assert.equal(sent?.headers["accept"], "application/vnd.github+json");
      assert.equal(sent?.headers["x-github-api-version"], GITHUB_API_VERSION);
      assert.equal(sent?.headers["user-agent"], "hail");
      const authorization = sent?.headers["authorization"] ?? "";
      assert.match(authorization, /^Bearer /u);
      const decoded = decode(authorization.slice("Bearer ".length));
      assert.equal(decoded.valid, true);
      assert.equal(decoded.payload["iss"], "Iv1.fictional");
    }
  });

  it("surfaces a refused app credential as forbidden, without the JWT in the error", async () => {
    const clock = new SteppingClock(start);
    const stub = new StubFetch().reply(
      { status: 401, body: { message: "A JSON web token could not be decoded" } },
      { status: 401, body: { message: "A JSON web token could not be decoded" } },
    );
    const tokens = createGitHubAppTokens({ fetch: stub.fetch, clock, issuer: "1", privateKey });
    await assert.rejects(tokens.token({ repo }), (err) => {
      assert.ok(isHostError(err, "forbidden"));
      const jwt = (stub.sent[0]?.headers["authorization"] ?? "").slice("Bearer ".length);
      assert.equal(err.message.includes(jwt), false);
      return true;
    });
  });
});

describe("GitHubPatTokens", () => {
  it("serves each identity from its own setting and names the missing one", async () => {
    const tokens = new GitHubPatTokens({
      botToken: () => "bot-credential",
      operatorToken: () => undefined,
      operatorTokenSetting: "HAIL_OPERATOR_TOKEN",
    });
    assert.deepEqual(await tokens.token({ repo }), { value: "bot-credential", scheme: "bearer" });
    await assert.rejects(tokens.token({ identity: "operator" }), (err) => {
      assert.ok(isHostError(err, "forbidden"));
      assert.match(err.message, /operator.*HAIL_OPERATOR_TOKEN/u);
      return true;
    });
    const none = new GitHubPatTokens({ botToken: () => "", botTokenSetting: "HAIL_GITHUB_TOKEN" });
    await assert.rejects(none.token({}), /HAIL_GITHUB_TOKEN/u);
  });
});

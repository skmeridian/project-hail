import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { BitbucketClient } from "../../../src/forge/bitbucket/client.js";
import { parseBitbucketSlug, prPath, repoPath } from "../../../src/forge/bitbucket/config.js";
import { resolveBitbucketOptions } from "../../../src/forge/bitbucket/config.js";
import { DEFAULT_RATE_LIMIT_WAIT_MS } from "../../../src/forge/bitbucket/index.js";
import { bitbucketErrorFromResponse } from "../../../src/forge/bitbucket/index.js";
import { createBitbucketTokenProvider } from "../../../src/forge/bitbucket/index.js";
import { classifyError } from "../../../src/core/types.js";
import { HostError, RateLimited, isHostError } from "../../../src/forge/types.js";
import { BASE, HEAD, HEAD_SHORT, REPO, commit, page } from "./fixtures.js";
import { API, StubTransport } from "./stubTransport.js";

const options = resolveBitbucketOptions({ forgeId: "bb", defaultForgeId: "main", maxPages: 3 });
const rejectsWith = (kind: HostError["kind"]) => (err: unknown) => isHostError(err, kind);

describe("bitbucket configuration and paths", () => {
  it("accepts only two-segment slugs of the configured forge", () => {
    assert.deepEqual(parseBitbucketSlug("octo-org/widgets"), {
      workspace: "octo-org",
      repo: "widgets",
    });
    for (const slug of ["widgets", "a/b/c", "a/b#1", "a/b:c", "a /b", "a//b"]) {
      assert.throws(() => parseBitbucketSlug(slug), rejectsWith("validation"));
    }
    assert.equal(repoPath(options, REPO), BASE);
    assert.throws(
      () => repoPath(options, { forgeId: "other", slug: REPO.slug }),
      rejectsWith("validation"),
    );
    assert.throws(() => prPath(options, { repo: REPO, number: 1.5 }), rejectsWith("validation"));
  });

  it("refuses a non-https base", () => {
    assert.throws(
      () => resolveBitbucketOptions({ forgeId: "bb", defaultForgeId: "bb", apiBase: "http://x" }),
      rejectsWith("validation"),
    );
  });
});

describe("bitbucket pagination", () => {
  it("follows next links and returns every value", async () => {
    const transport = new StubTransport()
      .on("GET /things", page([{ n: 1 }], `${API}/things?page=2`))
      .on("GET /things?page=2", page([{ n: 2 }]));
    const client = new BitbucketClient(transport, options);
    assert.deepEqual(await client.list("/things", REPO), [{ n: 1 }, { n: 2 }]);
  });

  it("throws truncated rather than return a partial list", async () => {
    const transport = new StubTransport().on("GET /things", page([{ n: 1 }], `${API}/things`));
    const client = new BitbucketClient(transport, options);
    await assert.rejects(client.list("/things", REPO), rejectsWith("truncated"));
    assert.equal(transport.requests.length, 3);
  });

  it("never follows a next link that leaves the API base", async () => {
    for (const next of ["https://evil.example/2.0/things", `${API}.evil.example/things`, 7]) {
      const transport = new StubTransport().on("GET /things", { values: [], next });
      const client = new BitbucketClient(transport, options);
      await assert.rejects(client.list("/things", REPO), rejectsWith("validation"));
      assert.equal(transport.requests.length, 1);
    }
  });

  it("throws validation when the body is not a page", async () => {
    const transport = new StubTransport().on("GET /things", { values: "nope" });
    await assert.rejects(
      new BitbucketClient(transport, options).list("/things", REPO),
      rejectsWith("validation"),
    );
  });
});

describe("bitbucket commit id resolution", () => {
  it("resolves an abbreviated id once and caches it", async () => {
    const transport = new StubTransport().on(`GET ${BASE}/commit/${HEAD_SHORT}`, commit());
    const client = new BitbucketClient(transport, options);
    assert.equal(await client.fullSha(REPO.slug, HEAD_SHORT, "bb"), HEAD);
    assert.equal(await client.fullSha(REPO.slug, HEAD_SHORT, "bb"), HEAD);
    assert.equal(await client.fullSha(REPO.slug, HEAD, "bb"), HEAD);
    assert.equal(transport.requests.length, 1);
  });

  it("rejects an answer that is not the full id of the requested commit", async () => {
    const transport = new StubTransport().on(
      `GET ${BASE}/commit/${HEAD_SHORT}`,
      commit("b".repeat(40)),
    );
    await assert.rejects(
      new BitbucketClient(transport, options).fullSha(REPO.slug, HEAD_SHORT, "bb"),
      rejectsWith("validation"),
    );
  });
});

describe("bitbucket error mapping", () => {
  const now = new Date("2026-01-01T00:00:00Z");
  const map = (status: number, headers: Record<string, string> = {}, json: unknown = undefined) =>
    bitbucketErrorFromResponse(status, headers, json, now);

  it("maps statuses to error kinds", () => {
    assert.equal(map(400).kind, "validation");
    assert.equal(map(401).kind, "forbidden");
    assert.equal(map(403).kind, "forbidden");
    assert.equal(map(404).kind, "not_found");
    assert.equal(map(409).kind, "conflict");
    assert.equal(map(500).kind, "transient");
    assert.equal(map(503).kind, "transient");
    assert.equal(map(555).kind, "transient");
    assert.equal(classifyError(map(555)).retryClass, "transient");
  });

  it("maps 429 to a rate limit that waits, with or without Retry-After", () => {
    const stated = map(429, { "retry-after": "90" });
    assert.ok(stated instanceof RateLimited);
    assert.equal(stated.resetAt.getTime(), now.getTime() + 90_000);
    const silent = map(429, { "x-ratelimit-nearlimit": "true" });
    assert.ok(silent instanceof RateLimited);
    assert.equal(silent.resetAt.getTime(), now.getTime() + DEFAULT_RATE_LIMIT_WAIT_MS);
    assert.equal(classifyError(silent).retryClass, "rate-limited");
  });

  it("keeps only a short single-line excerpt of the forge message", () => {
    const err = map(
      400,
      {},
      { type: "error", error: { message: `bad\r\nthing ${"x".repeat(500)}` } },
    );
    assert.ok(err.message.startsWith("bitbucket: HTTP 400: bad thing x"));
    assert.ok(err.message.length < 240);
    assert.equal(/[\r\n]/u.test(err.message), false);
  });

  it("reports a 555 from the transport as transient and passes a rate limit through", async () => {
    const limited = new RateLimited("slow down", "primary", now);
    const transport = new StubTransport()
      .on("GET /slow", new HostError("validation", "HTTP 555", 555))
      .on("GET /limited", limited);
    const client = new BitbucketClient(transport, options);
    await assert.rejects(client.getObject("/slow", REPO), rejectsWith("transient"));
    await assert.rejects(client.getObject("/limited", REPO), (err) => err === limited);
  });
});

describe("bitbucket token provider", () => {
  it("presents an access token as bearer and an API token as basic", async () => {
    const provider = createBitbucketTokenProvider({
      bot: { type: "access-token", token: "invented-bot-value" },
      operator: { type: "api-token", email: "operator", token: "invented-operator-value" },
    });
    assert.deepEqual(await provider.token({}), { value: "invented-bot-value", scheme: "bearer" });
    assert.deepEqual(await provider.token({ identity: "operator" }), {
      value: "invented-operator-value",
      scheme: "basic",
      username: "operator",
    });
  });

  it("fails closed, without echoing anything, when an identity has no credential", async () => {
    const provider = createBitbucketTokenProvider({ bot: { type: "access-token", token: "" } });
    await assert.rejects(provider.token({}), rejectsWith("forbidden"));
    await assert.rejects(provider.token({ identity: "operator" }), rejectsWith("forbidden"));
  });
});

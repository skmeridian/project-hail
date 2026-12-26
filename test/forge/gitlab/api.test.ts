import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createGitLabApi, nextLink } from "../../../src/forge/gitlab/api.js";
import { gitlabCapabilities, normaliseBaseUrl } from "../../../src/forge/gitlab/config.js";
import { budgetFromHeaders, rateLimitFromResponse } from "../../../src/forge/gitlab/rateLimit.js";
import { createGitLabTokenProvider } from "../../../src/forge/gitlab/tokens.js";
import { HostError, RateLimited } from "../../../src/forge/types.js";
import { assertLinear } from "../../util/growth.js";
import { PROJECT, repo } from "./fixtures.js";
import { StubTransport, ok } from "./stubTransport.js";

const INSTANCE = "https://gitlab.example";
const kind = (expected: string) => (err: unknown) =>
  err instanceof HostError && err.kind === expected;

function client(transport: StubTransport, maxPages?: number): ReturnType<typeof createGitLabApi> {
  return createGitLabApi({
    transport,
    instance: INSTANCE,
    forgeId: "gl",
    ...(maxPages === undefined ? {} : { maxPages }),
  });
}

describe("gitlab api client", () => {
  it("URL-encodes a nested project path and refuses a malformed one", () => {
    const api = client(new StubTransport());
    assert.equal(api.project(repo, "/merge_requests"), `${PROJECT.slice(7)}/merge_requests`);
    assert.throws(() => api.project({ forgeId: "gl", slug: "../admin" }), kind("validation"));
    assert.throws(() => api.project({ forgeId: "gl", slug: "a/b?x=1#y" }), kind("validation"));
  });

  it("refuses a repository of another forge before any request", async () => {
    const transport = new StubTransport();
    const call = { path: "/projects/x", repo: { forgeId: "elsewhere", slug: "a/b" } };
    await assert.rejects(client(transport).json(call), kind("validation"));
    assert.equal(transport.requests.length, 0);
  });

  it("reads every page by x-next-page and asks for 100 per page", async () => {
    const transport = new StubTransport().on(
      "GET",
      "/api/v4/things",
      ok([1, 2], { "x-next-page": "2" }),
      ok([3], { "x-next-page": "" }),
    );
    assert.deepEqual(
      await client(transport).all({ path: "/things", query: { state: "all" } }),
      [1, 2, 3],
    );
    assert.equal(transport.query(0).get("per_page"), "100");
    assert.equal(transport.query(1).get("page"), "2");
    assert.equal(transport.query(1).get("state"), "all");
  });

  it("follows a Link header only under this instance's API root", async () => {
    const next = `${INSTANCE}/api/v4/things?page=2&per_page=100`;
    const transport = new StubTransport()
      .on("GET", "/api/v4/things", ok([1], { link: `<${next}>; rel="next", <x>; rel="first"` }))
      .on("GET", next, ok([2]));
    assert.deepEqual(await client(transport).all({ path: "/things" }), [1, 2]);

    const evil = new StubTransport().on(
      "GET",
      "/api/v4/things",
      ok([1], { link: '<https://elsewhere.example/api/v4/things?page=2>; rel="next"' }),
    );
    await assert.rejects(client(evil).all({ path: "/things" }), kind("validation"));
    assert.equal(evil.requests.length, 1);
  });

  it("throws truncated instead of returning a partial list", async () => {
    const transport = new StubTransport().on(
      "GET",
      "/api/v4/things",
      ok([1], { "x-next-page": "2" }),
    );
    await assert.rejects(client(transport, 3).all({ path: "/things" }), kind("truncated"));
    assert.equal(transport.requests.length, 3);
  });

  it("throws validation when a page is not a list, and passes transport errors through", async () => {
    const notList = new StubTransport().on("GET", "/api/v4/things", ok({ message: "hello" }));
    await assert.rejects(client(notList).all({ path: "/things" }), kind("validation"));
    const limited = new RateLimited("slow down", "primary", new Date(0));
    const failing = new StubTransport().on("GET", "/api/v4/things", limited);
    await assert.rejects(client(failing).all({ path: "/things" }), (err) => err === limited);
  });

  it("remembers the request budget the instance reports", async () => {
    const headers = {
      "ratelimit-limit": "2000",
      "ratelimit-remaining": "1990",
      "ratelimit-reset": "1767225660",
      "ratelimit-name": "throttle_authenticated_api",
    };
    const transport = new StubTransport().on("GET", "/api/v4/user", ok({}, headers));
    const api = client(transport);
    assert.deepEqual(api.budgets(), []);
    await api.json({ path: "/user" });
    assert.deepEqual(api.budgets(), [
      {
        bucket: "throttle_authenticated_api",
        limit: 2000,
        remaining: 1990,
        resetAt: new Date(1767225660 * 1000),
      },
    ]);
  });

  it("parses Link headers", () => {
    assert.equal(nextLink('<https://a/1>; rel="prev", <https://a/3>; rel="next"'), "https://a/3");
    assert.equal(nextLink('<https://a/1>; rel="last"'), null);
    assert.equal(nextLink(undefined), null);
    assertLinear(nextLink, ["<", "<a>", "<a> ", "<a>;", " "]);
  });
});

describe("gitlab rate limits", () => {
  const now = new Date("2026-01-01T00:00:00Z");
  it("prefers Retry-After, then RateLimit-Reset, then a default wait", () => {
    const a = rateLimitFromResponse(
      429,
      { "retry-after": "30", "ratelimit-reset": "1", "ratelimit-limit": "9" },
      now,
    );
    assert.equal(a?.resetAt.getTime(), now.getTime() + 30_000);
    assert.equal(a?.scope, "primary");
    assert.equal(a?.retryClass, "rate-limited");
    const b = rateLimitFromResponse(
      429,
      { "ratelimit-reset": "1767225700", "ratelimit-limit": "9" },
      now,
    );
    assert.equal(b?.resetAt.getTime(), 1767225700_000);
    const c = rateLimitFromResponse(429, {}, now);
    assert.equal(c?.resetAt.getTime(), now.getTime() + 60_000);
    assert.equal(c?.scope, "secondary");
  });
  it("is null for any other status and ignores malformed headers", () => {
    assert.equal(rateLimitFromResponse(503, { "retry-after": "5" }, now), null);
    assert.equal(budgetFromHeaders({ "ratelimit-limit": "many" }), null);
    const d = rateLimitFromResponse(429, { "retry-after": "-3" }, now);
    assert.equal(d?.resetAt.getTime(), now.getTime() + 60_000);
  });
});

describe("gitlab config", () => {
  it("normalises the base URL and keeps a relative URL root", () => {
    assert.equal(normaliseBaseUrl(undefined), "https://gitlab.com");
    assert.equal(normaliseBaseUrl("https://git.example/gitlab/"), "https://git.example/gitlab");
    assert.equal(normaliseBaseUrl("http://localhost:8080"), "http://localhost:8080");
  });
  it("refuses plain http off loopback, credentials, queries and junk", () => {
    for (const url of [
      "http://git.example",
      ["https://user:pass", "git.example"].join("@"),
      "https://git.example/?a=1",
      "nope",
    ]) {
      assert.throws(() => normaliseBaseUrl(url), kind("validation"));
    }
  });
  it("declares capabilities from configuration", () => {
    const base = { forgeId: "gl", defaultForgeId: "gl" };
    const plain = gitlabCapabilities({ ...base, webhook: { secretToken: "s" } });
    assert.equal(plain.webhookAuth, "token-header");
    assert.equal(plain.mergeQueue, false);
    assert.equal(plain.mergeHeadGuard, "native");
    assert.equal(plain.approvals, "unbound");
    assert.equal(plain.branchSync, false);
    const full = gitlabCapabilities({ ...base, webhook: { signingToken: "t" }, mergeTrains: true });
    assert.equal(full.webhookAuth, "hmac-sha256");
    assert.equal(full.mergeQueue, true);
  });
});

describe("gitlab token provider", () => {
  it("reads the token at the moment of use and sends it as a bearer token", async () => {
    let current: string | undefined = " first ";
    const provider = createGitLabTokenProvider({ bot: () => current });
    assert.deepEqual(await provider.token({}), { value: "first", scheme: "bearer" });
    current = "second";
    assert.equal((await provider.token({ identity: "bot" })).value, "second");
  });
  it("refuses rather than call anonymously, without echoing anything", async () => {
    const provider = createGitLabTokenProvider({ bot: () => "" });
    await assert.rejects(provider.token({}), kind("forbidden"));
    await assert.rejects(provider.token({ identity: "operator" }), kind("forbidden"));
  });
});

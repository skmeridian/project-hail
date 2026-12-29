import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { GitHubApi, encodeRefPath, repoPath } from "../../../src/forge/github/api.js";
import { FetchTransport } from "../../../src/forge/transport.js";
import { RateLimited, isHostError } from "../../../src/forge/types.js";
import { FakeClock } from "../../fakes/clock.js";
import { StubFetch } from "../stubFetch.js";
import { tokens } from "./hostSetup.js";
import { API, StubTransport, data } from "./stubTransport.js";

const repo = { forgeId: "github", slug: "octo-org/widgets" };
const now = (): Date => new Date("2026-01-01T00:00:00Z");

function setup(maxPages?: number): { api: GitHubApi; transport: StubTransport } {
  const transport = new StubTransport();
  const api = new GitHubApi({
    transport,
    apiUrl: `${API}/`,
    now,
    ...(maxPages === undefined ? {} : { maxPages }),
  });
  return { api, transport };
}

const next = (path: string): Record<string, string> => ({
  link: `<${API}${path}>; rel="next", <${API}/last>; rel="last"`,
});

describe("GitHubApi: REST", () => {
  it("sends the media type, the API version, the repository and the identity", async () => {
    const { api, transport } = setup();
    transport.on("GET", "/repos/octo-org/widgets?x=1", { json: { ok: true } });
    const json = await api.json({
      method: "GET",
      path: repoPath(repo),
      query: { x: 1, skipped: undefined },
      repo,
      identity: "operator",
    });
    assert.deepEqual(json, { ok: true });
    const sent = transport.requests[0];
    assert.equal(sent?.headers?.["accept"], "application/vnd.github+json");
    assert.equal(sent?.headers?.["x-github-api-version"], "2026-03-10");
    assert.deepEqual(sent?.repo, repo);
    assert.equal(sent?.identity, "operator");
  });

  it("treats a missing JSON body as transient, not as an empty answer", async () => {
    const { api, transport } = setup();
    transport.on("GET", "/thing", { text: "<html>" });
    await assert.rejects(api.json({ method: "GET", path: "/thing" }), (err) =>
      isHostError(err, "transient"),
    );
  });

  it("follows the next link to the last page", async () => {
    const { api, transport } = setup();
    transport
      .on("GET", "/items?per_page=100", {
        json: [1, 2],
        headers: next("/items?per_page=100&page=2"),
      })
      .on("GET", "/items?per_page=100&page=2", { json: [3] });
    assert.deepEqual(await api.paginate({ method: "GET", path: "/items" }), [1, 2, 3]);
  });

  it("throws truncated at the page cap instead of returning a partial list", async () => {
    const { api, transport } = setup(2);
    transport.on("GET", /^\/items/u, { json: [1], headers: next("/items?per_page=100&page=9") });
    await assert.rejects(api.paginate({ method: "GET", path: "/items" }), (err) =>
      isHostError(err, "truncated"),
    );
    assert.equal(transport.requests.length, 2);
  });

  it("refuses a pagination link that leaves the API origin", async () => {
    const { api, transport } = setup();
    transport.on("GET", /^\/items/u, {
      json: [1],
      headers: { link: '<https://elsewhere.example/items?page=2>; rel="next"' },
    });
    await assert.rejects(api.paginate({ method: "GET", path: "/items" }), (err) =>
      isHostError(err, "validation"),
    );
    assert.equal(transport.requests.length, 1);
  });

  it("rejects a page that is not a list", async () => {
    const { api, transport } = setup();
    transport.on("GET", /^\/items/u, { json: { message: "surprise" } });
    await assert.rejects(api.paginate({ method: "GET", path: "/items" }), (err) =>
      isHostError(err, "validation"),
    );
  });

  it("builds repository and ref paths safely", () => {
    assert.equal(repoPath(repo), "/repos/octo-org/widgets");
    for (const slug of ["widgets", "a/b/c", "/b", "a/"]) {
      assert.throws(
        () => repoPath({ forgeId: "github", slug }),
        (err) => isHostError(err, "validation"),
      );
    }
    assert.equal(encodeRefPath("feature/a b#1"), "feature/a%20b%231");
  });
});

describe("GitHubApi: GraphQL", () => {
  it("returns data and sends variables", async () => {
    const { api, transport } = setup();
    transport.onGraphql("viewer", (variables) => data({ echoed: variables["a"] }));
    assert.deepEqual(await api.graphql("query { viewer { login } }", { a: 1 }), { echoed: 1 });
  });

  it("treats an error list as an error even when data is present", async () => {
    const { api, transport } = setup();
    transport.onGraphql("viewer", () => ({
      json: { data: { viewer: null }, errors: [{ type: "NOT_FOUND", message: "secret text" }] },
    }));
    await assert.rejects(
      api.graphql("query { viewer { login } }", {}),
      (err) => isHostError(err, "not_found") && !err.message.includes("secret text"),
    );
  });

  it("keeps partial data when a deleted comment node is the only NOT_FOUND error", async () => {
    const { api, transport } = setup();
    const answer = { editors: { issue: { id: "issue-1" }, comments: [null] } };
    transport.onGraphql("viewer", () => ({
      json: {
        data: answer,
        errors: [{ type: "NOT_FOUND", path: ["nodes", 0], message: "deleted comment" }],
      },
    }));
    assert.deepEqual(
      await api.graphql("query { viewer { login } }", {}, { allowMissingCommentNodes: true }),
      answer,
    );
  });

  it("does not ignore a NOT_FOUND inside a node that exists", async () => {
    const { api, transport } = setup();
    transport.onGraphql("viewer", () => ({
      json: { data: {}, errors: [{ type: "NOT_FOUND", path: ["nodes", 0, "editor"] }] },
    }));
    await assert.rejects(
      api.graphql("query { viewer { login } }", {}, { allowMissingCommentNodes: true }),
      (error) => isHostError(error, "not_found"),
    );
  });

  it("does not ignore a NOT_FOUND outside nodes or any other error", async () => {
    const { api, transport } = setup();
    transport.onGraphql("viewer", () => ({
      json: { data: { viewer: null }, errors: [{ type: "NOT_FOUND", path: ["repository"] }] },
    }));
    await assert.rejects(
      api.graphql("query { viewer { login } }", {}, { allowMissingCommentNodes: true }),
      (error) => isHostError(error, "not_found"),
    );
  });

  it("maps error types to host error kinds", async () => {
    for (const [type, kind] of [
      ["FORBIDDEN", "forbidden"],
      ["INSUFFICIENT_SCOPES", "forbidden"],
      ["UNPROCESSABLE", "validation"],
    ] as const) {
      const { api, transport } = setup();
      transport.onGraphql("viewer", () => ({ json: { errors: [{ type }] } }));
      await assert.rejects(api.graphql("query { viewer { login } }", {}), (err) =>
        isHostError(err, kind),
      );
    }
  });

  it("does not know what a mutation did when an error has no type", async () => {
    const spent = { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1767230000" };
    for (const [errors, headers, kind] of [
      [[{ message: "secret text" }], {}, "transient"],
      [[{ message: "secret text" }], spent, "transient"],
      [[{ type: "NOT_FOUND" }, {}], {}, "transient"],
      [[{ type: "NOT_FOUND" }], {}, "not_found"],
      [[{ type: "UNPROCESSABLE" }], {}, "validation"],
      [[{ type: "RATE_LIMITED" }], spent, "rate_limited"],
      [[{ type: "RATE_LIMITED" }, { message: "secret text" }], spent, "transient"],
      [[{ message: "secret text" }], { "retry-after": "120" }, "transient"],
    ] as const) {
      const { api, transport } = setup();
      transport.onGraphql("addStar", () => ({ json: { data: null, errors }, headers }));
      await assert.rejects(
        api.graphql("mutation { addStar { id } }", {}),
        (err) => isHostError(err, kind) && !err.message.includes("secret text"),
        kind,
      );
    }
    const { api, transport } = setup();
    transport.onGraphql("viewer", () => ({ json: { errors: [{ message: "no" }] } }));
    await assert.rejects(api.graphql("query { viewer { login } }", {}), (err) =>
      isHostError(err, "validation"),
    );
  });

  it("does not let the transport take the untyped error of a mutation for a rate limit", async () => {
    const headers = { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1767230000" };
    const ask = (query: string) => {
      const { fetch } = new StubFetch().reply({ status: 200, headers, body: { errors: [{}] } });
      const clock = new FakeClock(now());
      const transport = new FetchTransport({ baseUrl: API, fetch, tokens, clock });
      return new GitHubApi({ transport, apiUrl: `${API}/`, now }).graphql(query, {});
    };
    await assert.rejects(ask("mutation { addStar { id } }"), (err) =>
      isHostError(err, "transient"),
    );
    await assert.rejects(ask("query { viewer { login } }"), (err) => err instanceof RateLimited);
  });

  it("reports a primary rate limit with the reset time from the headers", async () => {
    const { api, transport } = setup();
    transport.onGraphql("viewer", () => ({
      json: { errors: [{ message: "limit" }] },
      headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1767230000" },
    }));
    await assert.rejects(api.graphql("query { viewer { login } }", {}), (err) => {
      assert.ok(err instanceof RateLimited);
      assert.equal(err.scope, "primary");
      assert.equal(err.resetAt.getTime(), 1767230000 * 1000);
      return true;
    });
  });

  it("reports a secondary rate limit from retry-after", async () => {
    const { api, transport } = setup();
    transport.onGraphql("viewer", () => ({
      json: { errors: [{ message: "slow down" }] },
      headers: { "retry-after": "120" },
    }));
    await assert.rejects(api.graphql("query { viewer { login } }", {}), (err) => {
      assert.ok(err instanceof RateLimited);
      assert.equal(err.scope, "secondary");
      assert.equal(err.resetAt.getTime(), now().getTime() + 120_000);
      return true;
    });
  });

  it("believes no time that lies more than two hours ahead", async () => {
    for (const far of [
      { "retry-after": "9".repeat(20) },
      { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "9".repeat(20) },
    ]) {
      const { api, transport } = setup();
      transport.onGraphql("viewer", () => ({ json: { errors: [{}] }, headers: far }));
      await assert.rejects(api.graphql("query { viewer { login } }", {}), (err) => {
        assert.ok(err instanceof RateLimited);
        assert.equal(err.resetAt.getTime(), now().getTime() + 2 * 3_600_000);
        return true;
      });
    }
  });

  it("reads every page of a connection", async () => {
    const { api, transport } = setup();
    transport.onGraphql("things", (variables) =>
      variables["after"] === null
        ? data({ things: { nodes: [1], pageInfo: { hasNextPage: true, endCursor: "c1" } } })
        : data({ things: { nodes: [2], pageInfo: { hasNextPage: false, endCursor: null } } }),
    );
    const nodes = await api.graphqlAll("query($after: String) { things }", {}, (d) => d["things"]);
    assert.deepEqual(nodes, [1, 2]);
    assert.equal(transport.requests.length, 2);
  });

  it("throws truncated when a connection never ends or lacks a cursor", async () => {
    const endless = setup(3);
    endless.transport.onGraphql("things", () =>
      data({ things: { nodes: [1], pageInfo: { hasNextPage: true, endCursor: "c" } } }),
    );
    await assert.rejects(
      endless.api.graphqlAll("query { things }", {}, (d) => d["things"]),
      (err) => isHostError(err, "truncated"),
    );
    const cursorless = setup();
    cursorless.transport.onGraphql("things", () =>
      data({ things: { nodes: [1], pageInfo: { hasNextPage: true, endCursor: null } } }),
    );
    await assert.rejects(
      cursorless.api.graphqlAll("query { things }", {}, (d) => d["things"]),
      (err) => isHostError(err, "truncated"),
    );
  });

  it("rejects a connection without page information", async () => {
    const { api, transport } = setup();
    transport.onGraphql("things", () => data({ things: { nodes: [] } }));
    await assert.rejects(
      api.graphqlAll("query { things }", {}, (d) => d["things"]),
      (err) => isHostError(err, "validation"),
    );
  });
});

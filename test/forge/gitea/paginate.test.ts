import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { isHostError } from "../../../src/forge/types.js";
import { hasNextLink, listAll } from "../../../src/forge/gitea/paginate.js";
import { R, repo, stubContext } from "./stubTransport.js";

const next = { link: '<https://forge.example/api/v1/x?page=2>; rel="next", <x>; rel="last"' };
const last = { link: '<https://forge.example/api/v1/x?page=1>; rel="prev", <x>; rel="first"' };

describe("gitea pagination", () => {
  it("recognises a next link", () => {
    assert.equal(hasNextLink(next.link), true);
    assert.equal(hasNextLink(last.link), false);
    assert.equal(hasNextLink("<x>; rel=next"), true);
    assert.equal(hasNextLink(undefined), false);
  });

  it("follows next links to the last page", async () => {
    const { context, transport } = stubContext({ pageSize: 2 });
    transport
      .on("GET", `${R}/pulls?page=1&limit=2`, { json: [1, 2], headers: next })
      .on("GET", `${R}/pulls?page=2&limit=2`, { json: [3], headers: last });
    assert.deepEqual(await listAll(context, `${R}/pulls`, { repo }), [1, 2, 3]);
    assert.equal(transport.requests.length, 2);
  });

  it("trusts the total count when there is no link header", async () => {
    const { context, transport } = stubContext({ pageSize: 50 });
    // The instance capped the page at two items although fifty were asked for.
    transport
      .on("GET", `${R}/pulls?page=1&limit=50`, { json: [1, 2], headers: { "x-total-count": "3" } })
      .on("GET", `${R}/pulls?page=2&limit=50`, { json: [3], headers: { "x-total-count": "3" } });
    assert.deepEqual(await listAll(context, `${R}/pulls`, { repo }), [1, 2, 3]);
  });

  it("reads until an empty page when the instance sends neither header", async () => {
    const { context, transport } = stubContext({ pageSize: 2 });
    transport
      .on("GET", `${R}/pulls?page=1&limit=2`, { json: [1, 2] })
      .on("GET", `${R}/pulls?page=2&limit=2`, { json: [] });
    assert.deepEqual(await listAll(context, `${R}/pulls`, { repo }), [1, 2]);
  });

  it("throws truncated instead of returning a partial list", async () => {
    const { context, transport } = stubContext({ pageSize: 1, maxPages: 2 });
    transport
      .on("GET", `${R}/pulls?page=1&limit=1`, { json: [1], headers: next })
      .on("GET", `${R}/pulls?page=2&limit=1`, { json: [2], headers: next });
    await assert.rejects(listAll(context, `${R}/pulls`, { repo }), (err) =>
      isHostError(err, "truncated"),
    );
  });

  it("throws truncated when the count promises items that never arrive", async () => {
    const { context, transport } = stubContext({ pageSize: 2 });
    transport
      .on("GET", `${R}/pulls?page=1&limit=2`, { json: [1], headers: { "x-total-count": "5" } })
      .on("GET", `${R}/pulls?page=2&limit=2`, { json: [], headers: { "x-total-count": "5" } });
    await assert.rejects(listAll(context, `${R}/pulls`, { repo }), (err) =>
      isHostError(err, "truncated"),
    );
  });

  it("sends one request to an endpoint without paging, yet follows a next link", async () => {
    const { context, transport } = stubContext();
    transport.on("GET", `${R}/issues/7/labels`, { json: [1] });
    assert.deepEqual(await listAll(context, `${R}/issues/7/labels`, { repo, paged: false }), [1]);
    assert.deepEqual(transport.calls(), [`GET ${R}/issues/7/labels`]);

    transport
      .on("GET", `${R}/issues/7/comments?since=x`, { json: [1], headers: next })
      .on("GET", `${R}/issues/7/comments?since=x&page=2`, { json: [2] });
    const all = await listAll(context, `${R}/issues/7/comments`, {
      repo,
      paged: false,
      query: { since: "x" },
    });
    assert.deepEqual(all, [1, 2]);
  });

  it("rejects a body that is not a list, and passes transport errors through", async () => {
    const { context, transport } = stubContext({ pageSize: 2 });
    transport.on("GET", `${R}/pulls?page=1&limit=2`, { json: { message: "nope" } });
    await assert.rejects(listAll(context, `${R}/pulls`, { repo }), (err) =>
      isHostError(err, "validation"),
    );
    await assert.rejects(listAll(context, `${R}/other`, { repo }), (err) =>
      isHostError(err, "unsupported"),
    );
  });
});

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { paginate, parseLinkHeader } from "../../src/forge/pagination.js";
import { isHostError } from "../../src/forge/types.js";
import type { HttpRequest, HttpResponse, HttpTransport } from "../../src/forge/types.js";

/** A transport that serves numbered pages of `perPage` items and links each to the next. */
function pagedTransport(pages: unknown[], links: (page: number) => string | undefined) {
  const requests: HttpRequest[] = [];
  const transport: HttpTransport = {
    request(request) {
      requests.push(request);
      const page = requests.length;
      const link = links(page);
      const response: HttpResponse = {
        status: 200,
        headers: link === undefined ? {} : { link },
        json: pages[page - 1],
        text: "",
        notModified: false,
      };
      return Promise.resolve(response);
    },
  };
  return { transport, requests };
}

const url = (page: number): string =>
  `https://forge.example/api/items?per_page=2&page=${String(page)}`;
const nextLink = (last: number) => (page: number) =>
  page < last
    ? `<${url(page + 1)}>; rel="next", <${url(last)}>; rel="last"`
    : `<${url(1)}>; rel="first"`;

describe("parseLinkHeader", () => {
  it("takes time in proportion to the length of a header it cannot read", () => {
    for (const unit of ["; a", ";  ", " :;", ";", ", "]) {
      const began = performance.now();
      parseLinkHeader(`<>;${unit.repeat(Math.ceil(100_000 / unit.length))};`);
      assert.ok(performance.now() - began < 2_000, JSON.stringify(unit));
    }
  });

  it("reads each relation, including commas inside a URL and unquoted or multiple rels", () => {
    assert.deepEqual(
      parseLinkHeader(
        '<https://forge.example/a?x=1,2&page=2>; rel="next", <https://forge.example/a?page=9>; rel=last,' +
          ' <https://forge.example/a?page=1>; title="x"; rel="first prev"',
      ),
      {
        next: "https://forge.example/a?x=1,2&page=2",
        last: "https://forge.example/a?page=9",
        first: "https://forge.example/a?page=1",
        prev: "https://forge.example/a?page=1",
      },
    );
  });

  it("returns nothing for a missing or malformed header", () => {
    assert.deepEqual(parseLinkHeader(undefined), {});
    assert.deepEqual(parseLinkHeader("<https://forge.example/a>"), {});
    assert.deepEqual(parseLinkHeader('<https://forge.example/a>;rel="next" '), {
      next: "https://forge.example/a",
    });
    assert.deepEqual(parseLinkHeader('<https://forge.example/a>; rel="next";'), {});
    assert.deepEqual(parseLinkHeader("not a link header"), {});
    assert.deepEqual(parseLinkHeader("<https://forge.example/a>"), {});
  });
});

describe("paginate", () => {
  const first: HttpRequest = {
    method: "GET",
    path: "/items?per_page=2",
    headers: { accept: "application/json" },
    identity: "operator",
    repo: { forgeId: "main", slug: "octo-org/widgets" },
    etag: '"v1"',
  };

  it("follows the forge's next links to the end and returns every item", async () => {
    const { transport, requests } = pagedTransport([[1, 2], [3, 4], [5]], nextLink(3));
    assert.deepEqual(await paginate(transport, first, { maxPages: 10 }), [1, 2, 3, 4, 5]);
    assert.deepEqual(
      requests.map((request) => request.url ?? request.path),
      ["/items?per_page=2", url(2), url(3)],
    );
    const later = requests[1];
    assert.equal(later?.path, undefined);
    assert.equal(
      later?.etag,
      undefined,
      "a later page is never conditional on the first page's validator",
    );
    assert.equal(later?.identity, "operator");
    assert.deepEqual(later?.repo, first.repo);
    assert.deepEqual(later?.headers, first.headers);
  });

  it("throws truncated instead of returning the pages it managed to read", async () => {
    const { transport, requests } = pagedTransport([[1, 2], [3, 4], [5]], nextLink(3));
    await assert.rejects(paginate(transport, first, { maxPages: 2 }), (err) =>
      isHostError(err, "truncated"),
    );
    assert.equal(requests.length, 2);
  });

  it("accepts a list that ends exactly on the page limit", async () => {
    const { transport } = pagedTransport([[1], [2]], nextLink(2));
    assert.deepEqual(await paginate(transport, first, { maxPages: 2 }), [1, 2]);
  });

  it("rejects a page that is not a list", async () => {
    const { transport } = pagedTransport([[1], { message: "oops" }], nextLink(2));
    await assert.rejects(paginate(transport, first, { maxPages: 5 }), (err) =>
      isHostError(err, "validation"),
    );
  });

  it("stops on next links that loop", async () => {
    const { transport, requests } = pagedTransport(
      [[1], [2], [3], [4]],
      () => `<${url(2)}>; rel="next"`,
    );
    await assert.rejects(paginate(transport, first, { maxPages: 50 }), (err) =>
      isHostError(err, "truncated"),
    );
    assert.equal(requests.length, 2);
  });

  it("supports forges that page in the body", async () => {
    const pages = [
      { values: ["a"], next: "https://forge.example/api/items?cursor=2" },
      { values: ["b"] },
    ];
    const { transport, requests } = pagedTransport(pages, () => undefined);
    const body = (response: HttpResponse) => response.json as { values: string[]; next?: string };
    const items = await paginate(transport, first, {
      maxPages: 5,
      itemsOf: (response) => body(response).values,
      nextOf: (response) => body(response).next,
    });
    assert.deepEqual(items, ["a", "b"]);
    assert.equal(requests[1]?.url, "https://forge.example/api/items?cursor=2");
  });
});

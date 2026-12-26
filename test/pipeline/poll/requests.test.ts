import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";

import { MemoryEtagCache } from "../../../src/forge/etagCache.js";
import { createGitHubCodeHost } from "../../../src/forge/github/host.js";
import { FetchTransport } from "../../../src/forge/transport.js";
import type { FetchFn } from "../../../src/forge/transport.js";
import { pollRepo } from "../../../src/pipeline/poll/index.js";
import type { PollDeps } from "../../../src/pipeline/poll/index.js";
import { FakeClock } from "../../fakes/clock.js";
import { MemoryPollCursorStore } from "../../fakes/pollCursorStore.js";
import { MemoryProcessedEventStore } from "../../fakes/processedEventStore.js";
import { tokens } from "../../forge/github/hostSetup.js";
import { page, pullJson } from "../../forge/github/restFixtures.js";
import { IngestRecorder } from "./support.js";

const API = "https://api.forge.example";
const repo = { forgeId: "github", slug: "octo-org/widgets" };

/** Answers like the REST and GraphQL API of a repository with `open` pull requests, and counts requests. */
class CountingForge {
  readonly counts = { listing: 0, reviews: 0, graphql: 0, notModified: 0 };
  readonly pulls: Record<string, unknown>[];

  constructor(open: number) {
    this.pulls = Array.from({ length: open }, (_, index) =>
      // As large as a real one, so that a page is too: about 20,000 characters.
      pullJson({ number: index + 1, node_id: `PR_${String(index + 1)}`, padding: "x".repeat(2e4) }),
    );
  }

  private answer(url: URL): { body: unknown; next?: string } {
    if (url.pathname === "/graphql") {
      this.counts.graphql += 1;
      const empty = page([]);
      const pullRequest = { reviewThreads: empty };
      return {
        body: { data: { repository: { issueOrPullRequest: { comments: empty }, pullRequest } } },
      };
    }
    if (url.pathname.endsWith("/reviews")) {
      this.counts.reviews += 1;
      return { body: [] };
    }
    assert.equal(url.pathname, `/repos/${repo.slug}/pulls`);
    this.counts.listing += 1;
    const number = Number(url.searchParams.get("page") ?? "1");
    const body = this.pulls.slice((number - 1) * 100, number * 100);
    if (number * 100 >= this.pulls.length) return { body };
    url.searchParams.set("page", String(number + 1));
    return { body, next: url.href };
  }

  readonly fetch: FetchFn = (href, init) => {
    const { body, next } = this.answer(new URL(href));
    const text = JSON.stringify(body);
    const etag = `"${createHash("sha256").update(text).digest("hex")}"`;
    const same = init.method === "GET" && init.headers["if-none-match"] === etag;
    if (same) this.counts.notModified += 1;
    const headers = {
      "content-type": "application/json",
      ...(init.method === "GET" ? { etag } : {}),
      ...(next === undefined ? {} : { link: `<${next}>; rel="next"` }),
    };
    return Promise.resolve({
      status: same ? 304 : 200,
      headers: {
        forEach: (visit: (value: string, name: string) => void) => {
          for (const [name, value] of Object.entries(headers)) visit(value, name);
        },
      },
      text: () => Promise.resolve(same ? "" : text),
    });
  };
}

describe("requests of an hour of polling", () => {
  it("lists 400 open pull requests in 4 requests and re-reads only the 40 opted-in ones", async () => {
    const forge = new CountingForge(400);
    const clock = new FakeClock(new Date("2026-03-01T10:00:00Z"));
    const transport = new FetchTransport({
      baseUrl: API,
      fetch: forge.fetch,
      tokens,
      clock,
      etagCache: new MemoryEtagCache(),
    });
    const host = createGitHubCodeHost({
      forgeId: "github",
      defaultForgeId: "github",
      transport,
      tokens,
      webhookSecrets: ["invented-webhook-secret"],
      apiUrl: API,
      clock,
    });
    const deps: PollDeps = {
      repos: () => [repo],
      sourceFor: () => ({
        listPrs: (of, filter) => host.prs.list(of, filter),
        getPr: (pr) => host.prs.get(pr),
        listComments: (target, options) => host.comments.list(target, options),
        listReviews: (pr) => host.reviews.list(pr),
        listThreads: (pr) => host.threads.list(pr),
      }),
      cursors: new MemoryPollCursorStore(),
      jobs: new IngestRecorder(),
      processedEvents: new MemoryProcessedEventStore(),
      defaultForgeId: "github",
      optIns: {
        get: (key) => {
          const at = "2026-03-01T09:00:00Z";
          return Promise.resolve(
            Number(key.split("#")[1]) <= 40 ? { at, stated: true, since: at } : null,
          );
        },
      },
    };
    const first = await pollRepo(deps, repo, clock.now());
    assert.equal(first.events, 400);
    assert.deepEqual(forge.counts, { listing: 4, reviews: 0, graphql: 0, notModified: 0 });

    // One hour at the default interval of 2 minutes, with nothing changing.
    for (let poll = 0; poll < 30; poll += 1) {
      clock.advance(2 * 60_000);
      assert.equal((await pollRepo(deps, repo, clock.now())).events, 0);
    }
    assert.deepEqual(forge.counts, {
      listing: 4 + 120,
      // Comments and threads are GraphQL on GitHub, reviews are REST.
      reviews: 40,
      graphql: 80,
      // Every page of every later listing, not only the first page.
      notModified: 120,
    });
  });
});

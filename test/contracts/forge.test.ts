import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { classifyError } from "../../src/core/types.js";
import { HostError, RateLimited, deliveryOf, isHostError, jobOf } from "../../src/forge/types.js";
import { isThreadOf, prRefFromThreadKey, repoKeyFor, threadKeyFor } from "../../src/forge/types.js";
import type {
  CodeHost,
  ConsentPolicy,
  ForgeCapabilities,
  ForgeRegistry,
} from "../../src/forge/types.js";
import type { HttpTransport, NormalisedEvent, PrRef, PullRequest } from "../../src/forge/types.js";
import type { TokenProvider, WebhookSource } from "../../src/forge/types.js";

const never = (): never => {
  throw new HostError("unsupported", "not called in a compile-time contract test");
};

const repo = { forgeId: "main", slug: "octo-org/widgets" };
const pr: PrRef = { repo, number: 7 };

/** A minimal object satisfying every required member of `CodeHost`. */
export function minimalCodeHost(): CodeHost {
  const capabilities: ForgeCapabilities = {
    labels: false,
    hiddenMarkers: false,
    threadResolve: false,
    drafts: "title-prefix",
    mergeHeadGuard: "emulated",
    mergeQueue: false,
    checks: true,
    requiredChecks: false,
    approvals: "unbound",
    webhookAuth: "token-header",
    editHistory: false,
    reviewerRequest: true,
    branchSync: false,
    issueSource: false,
    issueParts: false,
  };
  const pull: PullRequest = {
    ref: pr,
    hostId: "opaque-1",
    state: "open",
    draft: false,
    title: "Add a widget",
    body: "",
    author: { login: "alice" },
    headBranch: "feature/widget",
    headSha: "a".repeat(40),
    headIsFork: false,
    baseBranch: "main",
    labels: [],
    requestedReviewers: [{ login: "hail-bot[bot]", isBot: true }],
    updatedAt: "2026-01-01T00:00:00Z",
    url: "https://forge.example/octo-org/widgets/pulls/7",
  };
  const webhooks: WebhookSource = { verify: () => false, parse: () => null };
  return {
    kind: "gitea",
    forgeId: repo.forgeId,
    instance: "https://forge.example",
    capabilities,
    prs: {
      get: () => Promise.resolve(pull),
      list: () => Promise.resolve([pull]),
      mergeability: () => Promise.resolve({ conflicts: "unknown" }),
      size: () => Promise.resolve({ changedFiles: 1, additions: null, deletions: null }),
      files: () => Promise.resolve([{ path: "src/widget.ts", status: "added" }]),
      diff: () => Promise.resolve(""),
      create: never,
      update: () => Promise.resolve(),
      setDraft: () => Promise.resolve(),
      merge: (_pr, options) =>
        options.expectedHead === pull.headSha
          ? Promise.resolve({ mergeCommit: "b".repeat(40) })
          : Promise.reject(new HostError("head_moved", "the head changed")),
    },
    comments: { post: never, list: () => Promise.resolve([]), get: () => Promise.resolve(null) },
    reviews: {
      list: () => Promise.resolve([]),
      approve: () => Promise.resolve(),
      approvals: () => Promise.resolve({ state: "none", approvers: [] }),
    },
    threads: { list: () => Promise.resolve([]), reply: () => Promise.resolve() },
    checks: { atCommit: () => Promise.resolve([{ name: "build", status: "queued" }]) },
    repo: {
      defaultBranch: () => Promise.resolve("main"),
      branchHead: () => Promise.resolve(null),
      deleteBranch: () => Promise.resolve(),
      cloneUrl: (r) => `https://forge.example/${r.slug}.git`,
      prHeadRefspec: () => null,
      webUrl: () => "https://forge.example/",
    },
    identity: {
      whoami: () => Promise.resolve({ login: "hail-bot[bot]", isBot: true }),
      isSelf: (login) => login === "hail-bot[bot]",
      isBotAccount: (actor) => actor.isBot === true,
      gitCredentials: never,
      pushCredentials: never,
      rateBudget: () => Promise.resolve([]),
    },
    webhooks,
  };
}

describe("forge contracts", () => {
  it("can be satisfied by a minimal host without any optional capability", async () => {
    const host = minimalCodeHost();
    assert.equal(host.labels, undefined);
    assert.equal("setResolved" in host.threads, false);
    assert.equal((await host.prs.get(pr)).requestedReviewers.length, 1);
    await assert.rejects(
      host.prs.merge(pr, { method: "merge", expectedHead: "c".repeat(40) }),
      (err) => isHostError(err, "head_moved"),
    );
    const registry: ForgeRegistry = {
      defaultForgeId: "main",
      get: () => host,
      ids: () => ["main"],
    };
    assert.equal(registry.get("main").kind, "gitea");
  });

  it("types transport, tokens and every consent mode", async () => {
    const transport: HttpTransport = {
      request: (request) =>
        Promise.resolve({
          status: request.etag === undefined ? 200 : 304,
          headers: {},
          json: undefined,
          text: "",
          notModified: request.etag !== undefined,
        }),
    };
    const tokens: TokenProvider = {
      token: () => Promise.resolve({ value: "invented", scheme: "bearer" }),
      invalidate: () => undefined,
    };
    assert.equal(
      (await transport.request({ method: "GET", path: "/x", etag: "W/1", repo })).notModified,
      true,
    );
    assert.equal((await tokens.token({ repo, identity: "bot" })).scheme, "bearer");
    const policies: ConsentPolicy[] = [
      { mode: "label", label: "bot" },
      { mode: "reviewer" },
      { mode: "command", on: "bot:on", off: "bot:off" },
      { mode: "branch", pattern: "bot/*" },
    ];
    assert.deepEqual(
      policies.map((policy) => policy.mode),
      ["label", "reviewer", "command", "branch"],
    );
  });

  it("maps host errors to retry classes without message matching", () => {
    const reset = new Date("2026-01-01T00:05:00.000Z");
    assert.deepEqual(classifyError(new HostError("transient", "502")), { retryClass: "transient" });
    assert.deepEqual(classifyError(new HostError("not_found", "transient 503 timeout")), {
      retryClass: "fatal",
    });
    const limited = new RateLimited("slow down", "secondary", reset);
    assert.deepEqual(classifyError(limited), { retryClass: "rate-limited", retryAt: reset });
    assert.ok(isHostError(limited, "rate_limited"));
    assert.equal(limited.status, 429);
    assert.ok(!isHostError(new Error("x")));
  });

  it("keeps the default forge's thread keys bare and suffixes every other forge", () => {
    const other: PrRef = { repo: { forgeId: "lab", slug: "group/sub/project" }, number: 3 };
    assert.equal(threadKeyFor(pr, "main"), "octo-org/widgets#7");
    assert.equal(threadKeyFor(other, "main"), "group/sub/project#3@lab");
    assert.equal(repoKeyFor(repo, "main"), "octo-org/widgets");
    assert.equal(repoKeyFor(other.repo, "main"), "group/sub/project@lab");
    assert.deepEqual(prRefFromThreadKey("group/sub/project#3@lab", "main"), other);
    assert.deepEqual(prRefFromThreadKey("octo-org/widgets#7", "main"), pr);
    assert.equal(prRefFromThreadKey("not a key", "main"), null);
    for (const key of ["octo-org/widgets#8", "octo-org/widgets#7@lab", "octo-org/gadgets#7", "x"]) {
      assert.equal(isThreadOf(pr.repo, key, "main"), key === "octo-org/widgets#8", key);
    }
  });

  it("turns one event into one delivery and one job with the event's own keys", () => {
    const event: NormalisedEvent = {
      deliveryId: "d-1",
      event: "issue_comment",
      action: "created",
      kind: "comment",
      repo,
      threadKey: "octo-org/widgets#7",
      concurrencyKey: "octo-org/widgets#7",
      dedupeKey: "octo-org/widgets#7:comment:991",
      payload: { pr: 7, commentId: "991", author: "alice", body: "bot:fix" },
    };
    assert.deepEqual(jobOf(event), {
      kind: "comment",
      dedupeKey: event.dedupeKey,
      threadKey: event.concurrencyKey,
      deliveryId: "d-1",
      payload: {
        pr: 7,
        commentId: "991",
        author: "alice",
        body: "bot:fix",
        // One key per comment, whichever ingest path carried it.
        commandKey: "comment:991",
        forgeId: "main",
        repo: "octo-org/widgets",
        action: "created",
      },
    });
    const delivery = deliveryOf(event);
    assert.equal(delivery.deliveryId, "d-1");
    assert.equal(delivery.repo, "octo-org/widgets");
    assert.equal(delivery.action, "created");
  });
});

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { GitHubApi } from "../../../src/forge/github/api.js";
import { createChecks } from "../../../src/forge/github/checks.js";
import { createCommentReads } from "../../../src/forge/github/comments.js";
import { createIdentity } from "../../../src/forge/github/identity.js";
import { createLabelReads } from "../../../src/forge/github/labels.js";
import { createRepoReads } from "../../../src/forge/github/repo.js";
import { createReviewReads } from "../../../src/forge/github/reviews.js";
import { HostError, commandAuthors, isHostError } from "../../../src/forge/types.js";
import type { Comment, TokenProvider } from "../../../src/forge/types.js";
import { HEAD, R, checkRunJson, commentNode, page, pr, repo, user } from "./restFixtures.js";
import { API, StubTransport, data } from "./stubTransport.js";

const target = { kind: "pr", ...pr } as const;

function only(comments: readonly Comment[]): Comment {
  const [first] = comments;
  assert.ok(first !== undefined, "expected a comment");
  return first;
}

function setup(): { transport: StubTransport; api: GitHubApi } {
  const transport = new StubTransport();
  // No workflow runs unless a test says otherwise.
  transport.on("GET", /\/actions\/runs\?/u, { json: { total_count: 0, workflow_runs: [] } });
  return { transport, api: new GitHubApi({ transport, apiUrl: API }) };
}

describe("GitHub comments", () => {
  it("lists every page with edit and visibility facts", async () => {
    const { transport, api } = setup();
    transport.onGraphql("issueOrPullRequest", (variables) =>
      data({
        repository: {
          issueOrPullRequest:
            variables["after"] === null
              ? { __typename: "PullRequest", comments: page([commentNode()], "c1") }
              : {
                  __typename: "PullRequest",
                  comments: page([
                    commentNode({
                      fullDatabaseId: "5000000000",
                      databaseId: null,
                      author: { __typename: "Bot", login: "hail-bot" },
                      lastEditedAt: "2026-01-03T00:00:00Z",
                      updatedAt: "2026-01-03T00:00:00Z",
                      editor: { __typename: "User", login: "mallory", databaseId: 103 },
                      isMinimized: true,
                    }),
                  ]),
                },
        },
      }),
    );
    const list = await createCommentReads(api).list(target);
    assert.deepEqual(list[0], {
      id: "9001",
      author: { login: "alice", isBot: false },
      body: "bot:review",
      createdAt: "2026-01-02T00:00:00Z",
      updatedAt: "2026-01-02T00:00:00Z",
      edited: false,
      lastEditor: null,
      minimized: false,
    });
    assert.deepEqual(commandAuthors(only(list)), [{ login: "alice", isBot: false }]);
    // An App account gets the same spelling REST and webhooks use.
    assert.deepEqual(list[1]?.author, { login: "hail-bot[bot]", isBot: true });
    assert.equal(list[1]?.id, "5000000000");
    assert.equal(list[1]?.edited, true);
    assert.deepEqual(list[1]?.lastEditor, { login: "mallory", id: "103", isBot: false });
    assert.equal(list[1]?.minimized, true);
    assert.equal(transport.writes.length, 0);
  });

  it("reports an edit by a deleted account as edited, so it is never a command", async () => {
    const { transport, api } = setup();
    transport.onGraphql("issueOrPullRequest", () =>
      data({
        repository: {
          issueOrPullRequest: {
            comments: page([commentNode({ lastEditedAt: "2026-01-03T00:00:00Z", editor: null })]),
          },
        },
      }),
    );
    const comment = only(await createCommentReads(api).list(target));
    assert.equal(comment.edited, true);
    assert.equal(comment.lastEditor, null);
    // The fixture's timestamps are equal: only the explicit edit state stops it.
    assert.equal(comment.updatedAt, comment.createdAt);
    assert.equal(commandAuthors(comment), null);
  });

  it("filters by update time and answers not-found for a missing subject", async () => {
    const { transport, api } = setup();
    transport.onGraphql("issueOrPullRequest", (_variables, call) =>
      call === 1
        ? data({
            repository: {
              issueOrPullRequest: {
                comments: page([
                  commentNode(),
                  commentNode({ fullDatabaseId: "9002", updatedAt: "2026-02-01T00:00:00Z" }),
                ]),
              },
            },
          })
        : data({ repository: { issueOrPullRequest: null } }),
    );
    const comments = createCommentReads(api);
    const recent = await comments.list(target, { since: "2026-01-15T00:00:00Z" });
    assert.deepEqual(
      recent.map((comment) => comment.id),
      ["9002"],
    );
    await assert.rejects(comments.list(target), (err) => isHostError(err, "not_found"));
  });

  it("gets one comment with its editor, and null when it is gone", async () => {
    const { transport, api } = setup();
    transport
      .on("GET", `${R}/issues/comments/9001`, { json: { id: 9001, node_id: "IC_1", body: "x" } })
      .on("GET", `${R}/issues/comments/404`, new HostError("not_found", "gone", 404))
      .onGraphql("node(id", (variables) => {
        assert.equal(variables["id"], "IC_1");
        return data({ node: commentNode({ isMinimized: true }) });
      });
    const comments = createCommentReads(api);
    assert.equal((await comments.get(repo, "9001"))?.minimized, true);
    assert.equal(await comments.get(repo, "404"), null);
    await assert.rejects(comments.get(repo, "../pulls/1"), (err) => isHostError(err, "validation"));
  });
});

describe("GitHub labels and reviews", () => {
  it("lists label names", async () => {
    const { transport, api } = setup();
    transport.on("GET", `${R}/issues/7/labels?per_page=100`, {
      json: [{ name: "bot" }, { name: "docs" }],
    });
    assert.deepEqual(await createLabelReads(api).list(target), ["bot", "docs"]);
  });

  it("lists reviews with the commit each was submitted on", async () => {
    const { transport, api } = setup();
    transport.on("GET", `${R}/pulls/7/reviews?per_page=100`, {
      json: [
        {
          id: 1,
          user: user("bob"),
          state: "CHANGES_REQUESTED",
          body: "fix it",
          commit_id: HEAD,
          submitted_at: "2026-01-02T00:00:00Z",
        },
        { id: 2, user: user("hail-bot[bot]", "Bot"), state: "PENDING", body: "", commit_id: null },
      ],
    });
    assert.deepEqual(await createReviewReads(api).list(pr), [
      {
        id: "1",
        author: { login: "bob", isBot: false },
        state: "changes_requested",
        body: "fix it",
        commit: HEAD,
        submittedAt: "2026-01-02T00:00:00Z",
      },
      {
        id: "2",
        author: { login: "hail-bot[bot]", isBot: true },
        state: "pending",
        body: "",
        submittedAt: "",
      },
    ]);
  });

  it("reads each review's text with who changed it", async () => {
    const { transport, api } = setup();
    const bob = { __typename: "User", login: "bob", databaseId: 5 };
    const node = (id: string, lastEditedAt: string | null, editor: unknown): unknown => ({
      ...{ fullDatabaseId: id, author: bob, body: "Text.", lastEditedAt, editor },
    });
    const at = "2026-01-03T00:00:00Z";
    transport.onGraphql("reviews(first", ({ after }) => {
      const nodes =
        after === null ? [node("1", null, null), node("2", at, bob)] : [node("3", at, null)];
      const reviews = page(nodes, after === null ? "c1" : null);
      return data({ repository: { pullRequest: { reviews } } });
    });
    const author = { login: "bob", id: "5", isBot: false };
    const base = { author, body: "Text." };
    assert.deepEqual(await createReviewReads(api).texts(pr), [
      { ...base, reviewId: "1", edited: false },
      { ...base, reviewId: "2", edited: true, lastEditor: author },
      { ...base, reviewId: "3", edited: true, lastEditor: null },
    ]);
  });

  it("reads who dismissed a review, what it had said, and whether a push did it", async () => {
    const { transport, api } = setup();
    const dismissed = (review_id: number, actor: unknown, more: object = {}): unknown => ({
      event: "review_dismissed",
      actor,
      dismissed_review: { review_id, state: "changes_requested", ...more },
    });
    transport.on("GET", /\/issues\/7\/events/u, {
      json: [
        { event: "labeled", actor: user("bob") },
        dismissed(1, { login: "alice", id: 5, type: "User" }),
        dismissed(2, user("bob"), { dismissal_commit_id: HEAD }),
        dismissed(3, null, { state: "something-new" }),
      ],
    });
    const base = { previous: "changes_requested", stale: false };
    assert.deepEqual(await createReviewReads(api).dismissals(pr), [
      { ...base, reviewId: "1", by: { login: "alice", id: "5", isBot: false } },
      { ...base, reviewId: "2", by: { login: "bob", isBot: false }, stale: true },
      { ...base, reviewId: "3", by: null, previous: null },
    ]);
  });

  it("rejects a review state it does not know", async () => {
    const { transport, api } = setup();
    transport.on("GET", /\/reviews/u, {
      json: [{ id: 1, user: user("bob"), state: "ENDORSED", body: "" }],
    });
    await assert.rejects(createReviewReads(api).list(pr), (err) => isHostError(err, "validation"));
  });

  it("summarises approvals with GitHub's verdict and each approver's commit", async () => {
    const { transport, api } = setup();
    const review = (login: string, state: string, oid: string | null): unknown => ({
      state,
      submittedAt: "2026-01-02T00:00:00Z",
      author: { __typename: "User", login },
      commit: oid === null ? null : { oid },
    });
    transport.onGraphql("latestOpinionatedReviews", () =>
      data({
        repository: {
          pullRequest: {
            reviewDecision: "CHANGES_REQUESTED",
            latestOpinionatedReviews: page([
              review("alice", "APPROVED", HEAD),
              review("bob", "CHANGES_REQUESTED", null),
              review("carol", "DISMISSED", HEAD),
            ]),
          },
        },
      }),
    );
    assert.deepEqual(await createReviewReads(api).approvals(pr), {
      state: "changes_requested",
      approvers: [
        {
          approver: { login: "alice", isBot: false },
          state: "approved",
          commit: HEAD,
          at: "2026-01-02T00:00:00Z",
        },
        {
          approver: { login: "bob", isBot: false },
          state: "changes_requested",
          at: "2026-01-02T00:00:00Z",
        },
      ],
    });
  });

  it("reports no verdict when no rule asks for a review", async () => {
    const { transport, api } = setup();
    transport.onGraphql("latestOpinionatedReviews", () =>
      data({
        repository: { pullRequest: { reviewDecision: null, latestOpinionatedReviews: page([]) } },
      }),
    );
    assert.deepEqual(await createReviewReads(api).approvals(pr), { state: "none", approvers: [] });
  });
});

describe("GitHub checks", () => {
  const runs = (list: unknown[], total = list.length): unknown => ({
    total_count: total,
    check_runs: list,
  });

  it("reads the title a producer gives its result, where there is one", async () => {
    const { transport, api } = setup();
    transport
      .on("GET", `${R}/commits/${HEAD}/check-runs?filter=latest&per_page=100`, {
        json: runs([
          checkRunJson({ id: 1, name: "hail/clear", output: { title: "hold: Lift the hold." } }),
          checkRunJson({ id: 2, name: "lint", output: { title: null } }),
        ]),
      })
      .on("GET", `${R}/commits/${HEAD}/statuses?per_page=100`, { json: [] });
    const found = await createChecks(api).atCommit(repo, HEAD);
    assert.deepEqual(
      found.map(({ name, title }) => [name, title]),
      [
        ["hail/clear", "hold: Lift the hold."],
        ["lint", undefined],
      ],
    );
  });

  it("merges check runs and commit statuses, newest per name and source", async () => {
    const { transport, api } = setup();
    transport
      .on("GET", `${R}/commits/${HEAD}/check-runs?filter=latest&per_page=100`, {
        json: runs([
          checkRunJson({ id: 1, conclusion: "failure" }),
          checkRunJson({ id: 2, started_at: "2026-01-02T01:00:00Z" }),
          checkRunJson({ id: 3, app: { id: 99, slug: "other-app" }, conclusion: "stale" }),
          checkRunJson({
            id: 4,
            name: "lint",
            status: "queued",
            conclusion: null,
            started_at: null,
            completed_at: null,
          }),
        ]),
      })
      .on("GET", `${R}/commits/${HEAD}/statuses?per_page=100`, {
        json: [
          {
            context: "deploy/preview",
            state: "pending",
            creator: { login: "deployer[bot]", type: "Bot", id: 901 },
            created_at: "2026-01-02T02:00:00Z",
            updated_at: "2026-01-02T02:00:00Z",
            target_url: null,
          },
          {
            context: "deploy/preview",
            state: "success",
            creator: { login: "deployer[bot]", type: "Bot", id: 901 },
            created_at: "2026-01-02T01:00:00Z",
            updated_at: "2026-01-02T01:00:00Z",
          },
          {
            context: "license",
            state: "error",
            creator: null,
            created_at: "2026-01-02T01:00:00Z",
            updated_at: "2026-01-02T01:30:00Z",
          },
        ],
      });
    const checks = await createChecks(api).atCommit(repo, HEAD.toUpperCase());
    assert.deepEqual(
      checks.map((check) => [
        check.name,
        check.source,
        check.status,
        check.conclusion,
        check.origin,
      ]),
      [
        ["ci", "widget-ci", "completed", "success", "check-run"],
        ["ci", "other-app", "completed", "unknown", "check-run"],
        ["lint", "widget-ci", "queued", undefined, "check-run"],
        ["deploy/preview", "deployer[bot]", "in_progress", undefined, "status"],
        ["license", undefined, "completed", "failure", "status"],
      ],
    );
    // Results bind to a stable producer id, never to a display name.
    assert.deepEqual(
      checks.map((check) => check.sourceId),
      ["app:11", "app:99", "app:11", "user:901", undefined],
    );
    assert.ok(checks.every((check) => check.headSha === HEAD));
    assert.equal(checks[0]?.headSha, HEAD);
    assert.equal(checks[0]?.startedAt, "2026-01-02T01:00:00Z");
    assert.equal(checks[0]?.pipelineId, "500");
    assert.equal(checks[3]?.createdAt, "2026-01-02T02:00:00Z");
  });

  it("refuses a branch name or a short commit id", async () => {
    const { transport, api } = setup();
    for (const ref of ["main", "abc1234"]) {
      await assert.rejects(createChecks(api).atCommit(repo, ref), (err) =>
        isHostError(err, "validation"),
      );
    }
    assert.equal(transport.requests.length, 0);
  });

  it("throws truncated when fewer runs arrive than GitHub counted", async () => {
    const { transport, api } = setup();
    transport.on("GET", /check-runs/u, { json: runs([checkRunJson()], 2) });
    await assert.rejects(createChecks(api).atCommit(repo, HEAD), (err) =>
      isHostError(err, "truncated"),
    );
  });

  it("returns an empty list, not an error, when nothing reported", async () => {
    const { transport, api } = setup();
    transport.on("GET", /check-runs/u, { json: runs([]) }).on("GET", /statuses/u, { json: [] });
    assert.deepEqual(await createChecks(api).atCommit(repo, HEAD), []);
  });
});

describe("GitHub repository facts", () => {
  it("reads the default branch and a branch head", async () => {
    const { transport, api } = setup();
    transport
      .on("GET", R, { json: { default_branch: "main" } })
      .on("GET", `${R}/git/ref/heads/feature/a%23b`, {
        json: { ref: "refs/heads/feature/a#b", object: { sha: HEAD } },
      });
    const meta = createRepoReads(api);
    assert.equal(await meta.defaultBranch(repo), "main");
    assert.equal(await meta.branchHead(repo, "feature/a#b"), HEAD);
  });

  it("reads the immutable id, and never makes one up", async () => {
    const { transport, api } = setup();
    transport.on("GET", R, { json: { id: 4711, full_name: "octo-org/widgets" } });
    assert.equal(await createRepoReads(api).stableId(repo), "4711");
    const other = setup();
    other.transport.on("GET", R, { json: { full_name: "octo-org/widgets" } });
    await assert.rejects(createRepoReads(other.api).stableId(repo));
  });

  it("calls a repository private only when GitHub says so", async () => {
    const answer = (json: Record<string, unknown>): Promise<boolean> => {
      const { transport, api } = setup();
      transport.on("GET", R, { json });
      return createRepoReads(api).isPublic(repo);
    };
    assert.equal(await answer({ private: true }), false);
    assert.equal(await answer({ private: false }), true);
    await assert.rejects(answer({ full_name: "octo-org/widgets" }));
  });

  it("answers null only for a branch GitHub says is missing", async () => {
    const { transport, api } = setup();
    transport
      .on("GET", `${R}/git/ref/heads/gone`, new HostError("not_found", "no ref", 404))
      .on("GET", `${R}/git/ref/heads/feat`, {
        json: { ref: "refs/heads/feature", object: { sha: HEAD } },
      })
      .on("GET", `${R}/git/ref/heads/broken`, new HostError("transient", "bad gateway", 502));
    const meta = createRepoReads(api);
    assert.equal(await meta.branchHead(repo, "gone"), null);
    assert.equal(await meta.branchHead(repo, "feat"), null);
    await assert.rejects(meta.branchHead(repo, "broken"), (err) => isHostError(err, "transient"));
  });

  describe("a file at a commit", () => {
    // The commit is a part of the scripted path: a read at anything else is refused by the stub.
    const FILE = `${R}/contents/docs/agent%20rules.md?ref=${HEAD}`;
    const read = (json: unknown, max = 100) => {
      const { transport, api } = setup();
      transport.on("GET", FILE, { json });
      return createRepoReads(api).fileAt(repo, "docs/agent rules.md", HEAD, max);
    };
    const file = (raw: Uint8Array, over: object = {}) => ({
      ...{ type: "file", encoding: "base64", size: raw.length, ...over },
      content: Buffer.from(raw)
        .toString("base64")
        .replace(/(.{8})/gu, "$1\n"),
    });

    it("reads it at exactly that commit", async () => {
      const { transport, api } = setup();
      const text = "Use the metric system.\r\nGrüße\n";
      const raw = Buffer.from(text);
      transport.on("GET", FILE, { json: file(raw) });
      const found = await createRepoReads(api).fileAt(repo, "docs/agent rules.md", HEAD, 100);
      assert.deepEqual(found, { kind: "text", text, bytes: raw.length });
    });

    it("does not cut a file above the limit, and gives no text of what is not text", async () => {
      const raw = Buffer.from("0123456789");
      assert.deepEqual(await read(file(raw), 9), { kind: "too-large", bytes: 10 });
      assert.equal((await read(file(raw), 10))?.kind, "text");
      // From one megabyte on GitHub sends the size and no content.
      const huge = { type: "file", encoding: "none", size: 2_000_000, content: "" };
      assert.deepEqual(await read(huge), { kind: "too-large", bytes: 2_000_000 });
      for (const other of [
        [{ type: "file", path: "docs/agent rules.md/a" }],
        { type: "submodule", size: 0 },
        file(Uint8Array.of(0xff, 0xfe, 0x41)),
        file(Buffer.from("a\0b")),
      ]) {
        assert.deepEqual(await read(other), { kind: "not-text" });
      }
      await assert.rejects(read(file(raw, { size: 11 })), (err) => isHostError(err, "transient"));
    });

    it("answers null only when the commit is there and the file is not", async () => {
      const gone = new HostError("not_found", "Not Found", 404);
      const ask = (commit: HostError | null, first = gone) => {
        const { transport, api } = setup();
        transport
          .on("GET", FILE, first)
          .on("GET", `${R}/git/commits/${HEAD}`, commit ?? { json: { sha: HEAD } });
        return createRepoReads(api).fileAt(repo, "docs/agent rules.md", HEAD, 100);
      };
      assert.equal(await ask(null), null);
      await assert.rejects(ask(gone), (err) => isHostError(err, "transient"));
      const refused = new HostError("forbidden", "no", 403);
      await assert.rejects(ask(null, refused), (err) => isHostError(err, "forbidden"));
    });

    it("asks for nothing outside the repository, and at no branch", async () => {
      const { transport, api } = setup();
      for (const [path, commit] of [
        ["../../user", HEAD],
        ["AGENTS.md", "main"],
        ["AGENTS.md", HEAD.slice(0, 12)],
      ] as const) {
        await assert.rejects(createRepoReads(api).fileAt(repo, path, commit, 100), (err) =>
          isHostError(err, "validation"),
        );
      }
      assert.equal(transport.requests.length, 0);
    });
  });

  it("reads the parents of a commit, the first one first", async () => {
    const [first, second] = ["b".repeat(40), "c".repeat(40)];
    const ask = (answer: unknown, commit = HEAD) => {
      const { transport, api } = setup();
      const reply = answer instanceof HostError ? answer : { json: answer };
      transport.on("GET", `${R}/git/commits/${HEAD}`, reply);
      return createRepoReads(api).parentsOf(repo, commit);
    };
    const parents = [{ sha: first }, { sha: second }];
    assert.deepEqual(await ask({ sha: HEAD, parents }), [first, second]);
    assert.deepEqual(await ask({ sha: HEAD, parents: [] }), []);
    await assert.rejects(ask({ sha: first, parents }), (err) => isHostError(err, "transient"));
    await assert.rejects(ask({ sha: HEAD }), (err) => isHostError(err));
    await assert.rejects(ask({}, "main"), (err) => isHostError(err, "validation"));
    const gone = new HostError("not_found", "Not Found", 404);
    await assert.rejects(ask(gone), (err) => isHostError(err, "not_found"));
  });

  it("builds URLs without credentials", () => {
    const meta = createRepoReads(
      new GitHubApi({ transport: new StubTransport() }),
      "https://forge.example/",
    );
    assert.equal(meta.cloneUrl(repo), "https://forge.example/octo-org/widgets.git");
    assert.equal(meta.prHeadRefspec(pr), "refs/pull/7/head");
    assert.equal(meta.webUrl(target), "https://forge.example/octo-org/widgets/pull/7");
    assert.equal(
      meta.webUrl({ kind: "issue", ...pr }),
      "https://forge.example/octo-org/widgets/issues/7",
    );
    assert.equal(
      meta.webUrl({ kind: "commit", repo, sha: HEAD }),
      `https://forge.example/octo-org/widgets/commit/${HEAD}`,
    );
    assert.equal(meta.webUrl({ kind: "repo", repo }), "https://forge.example/octo-org/widgets");
  });
});

describe("GitHub identity", () => {
  const tokens: TokenProvider = {
    token: () =>
      Promise.resolve({ value: "invented-token-value", scheme: "bearer", expiresAt: new Date(0) }),
    invalidate: () => undefined,
  };

  it("learns its own login and recognises every spelling of it", async () => {
    const { transport, api } = setup();
    transport.onGraphql("viewer", () =>
      data({ viewer: { __typename: "User", login: "hail-bot[bot]" } }),
    );
    const identity = createIdentity({ api, tokens, selfLogins: ["Operator-Account"] });
    assert.equal(identity.isSelf("hail-bot"), false);
    assert.deepEqual(await identity.whoami(), { login: "hail-bot[bot]", isBot: true });
    assert.equal(identity.isSelf("hail-bot"), true);
    assert.equal(identity.isSelf("HAIL-BOT[bot]"), true);
    assert.equal(identity.isSelf("operator-account"), true);
    assert.equal(identity.isSelf("alice"), false);
  });

  it("does not adopt the operator account as the bot", async () => {
    const { transport, api } = setup();
    transport.onGraphql("viewer", () => data({ viewer: { __typename: "User", login: "alice" } }));
    const identity = createIdentity({ api, tokens });
    await identity.whoami("operator");
    assert.equal(transport.requests[0]?.identity, "operator");
    assert.equal(identity.isSelf("alice"), false);
  });

  it("tells automation accounts apart and hands out git credentials", async () => {
    const { api } = setup();
    const identity = createIdentity({ api, tokens });
    assert.equal(identity.isBotAccount({ login: "deployer[bot]" }), true);
    assert.equal(identity.isBotAccount({ login: "svc", isBot: true }), true);
    assert.equal(identity.isBotAccount({ login: "alice" }), false);
    assert.deepEqual(await identity.gitCredentials(repo), {
      username: "x-access-token",
      password: "invented-token-value",
      expiresAt: new Date(0),
    });
  });

  it("reads the rate budget per bucket", async () => {
    const { transport, api } = setup();
    transport.on("GET", "/rate_limit", {
      json: { resources: { core: { limit: 5000, remaining: 4990, reset: 1767230000, used: 10 } } },
    });
    assert.deepEqual(await createIdentity({ api, tokens }).rateBudget(), [
      { bucket: "core", remaining: 4990, limit: 5000, resetAt: new Date(1767230000 * 1000) },
    ]);
  });
});

describe("GitHub label and account by name and id", () => {
  it("answers a label as the repository spells it, and null for none", async () => {
    const { transport, api } = setup();
    transport
      .on("GET", `${R}/labels/Needs%20Work`, { json: { name: "needs work" } })
      .on("GET", `${R}/labels/absent`, new HostError("not_found", "no label", 404))
      .on("GET", `${R}/labels/boom`, new HostError("transient", "bad gateway", 502));
    const labels = createLabelReads(api);
    assert.equal(await labels.find(repo, "Needs Work"), "needs work");
    assert.equal(await labels.find(repo, "absent"), null);
    await assert.rejects(labels.find(repo, "boom"), (error) => isHostError(error, "transient"));
  });

  it("answers the account with an id, and null for none or for what is no id of GitHub", async () => {
    const { transport, api } = setup();
    transport
      .on("GET", "/user/4000", { json: { id: 4000, login: "hail-bot[bot]", type: "Bot" } })
      .on("GET", "/user/9", new HostError("not_found", "no account", 404));
    const tokens: TokenProvider = {
      token: () => assert.fail("the transport brings the credential"),
      invalidate: () => undefined,
    };
    const identity = createIdentity({ api, tokens });
    assert.deepEqual(await identity.account?.("4000", repo), {
      ...{ id: "4000", login: "hail-bot[bot]", isBot: true },
    });
    assert.equal(await identity.account?.("9", repo), null);
    const before = transport.requests.length;
    assert.equal(await identity.account?.("../repos", repo), null);
    assert.equal(transport.requests.length, before);
  });
});

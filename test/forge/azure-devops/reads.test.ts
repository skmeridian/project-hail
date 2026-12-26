import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { AdoCheckReads } from "../../../src/forge/azure-devops/checkReads.js";
import { AdoConversationReads } from "../../../src/forge/azure-devops/conversationReads.js";
import { AdoPullRequestReads } from "../../../src/forge/azure-devops/prReads.js";
import { AdoRepoReads } from "../../../src/forge/azure-devops/repoReads.js";
import { HostError } from "../../../src/forge/types.js";
import { ALICE, BOB, HEAD, OTHER, PR, PROJECT_ID, REPO, REPO_PATH } from "./support.js";
import { StubTransport, listBody, rejection, stubContext, wirePr, wireThread } from "./support.js";

const PR_ONE = new RegExp(`^${REPO_PATH}/pullrequests/7\\?`, "u");
const PR_LIST = new RegExp(`^${REPO_PATH}/pullrequests\\?`, "u");
const sub = (resource: string): RegExp =>
  new RegExp(`^${REPO_PATH}/pullRequests/7/${resource}\\?`, "u");
const kindOf = (err: unknown): string =>
  err instanceof HostError ? err.kind : `not a HostError: ${String(err)}`;

describe("azure devops pull request reads", () => {
  it("reads a pull request with a pinned api-version", async () => {
    const transport = new StubTransport().on("GET", PR_ONE, {
      json: wirePr({ reviewers: [{ ...BOB, vote: 0 }] }),
    });
    const pr = await new AdoPullRequestReads(stubContext(transport)).get(PR);
    assert.deepEqual(pr, {
      ref: { ...PR, repo: { ...PR.repo, id: "4e900000-0000-4000-8000-000000000005" } },
      hostId: "7",
      state: "open",
      draft: false,
      title: "Add a widget",
      body: "Adds the widget.",
      author: { login: "alice", id: ALICE.id },
      headBranch: "feature/widget",
      headSha: HEAD,
      headIsFork: false,
      baseBranch: "main",
      labels: ["bot"],
      requestedReviewers: [{ login: "bob", id: BOB.id }],
      updatedAt: "2026-03-01T10:00:00Z",
      url: "https://ado.example/octo-org/widgets-project/_git/widgets/pullrequest/7",
    });
    assert.deepEqual(transport.paths(), [`${REPO_PATH}/pullrequests/7?api-version=7.1`]);
    assert.equal(transport.requests[0]?.repo, REPO);
  });

  it("spells the repository id as stableId does, and leaves out an empty one", async () => {
    const read = async (id: string) => {
      const transport = new StubTransport().on("GET", PR_ONE, {
        json: wirePr({ repository: { id } }),
      });
      return (await new AdoPullRequestReads(stubContext(transport)).get(PR)).ref.repo;
    };
    const id = "4E900000-0000-4000-8000-00000000000A";
    assert.deepEqual(await read(id), { ...PR.repo, id: id.toLowerCase() });
    assert.deepEqual(await read(""), PR.repo);
  });

  it("reads labels from the label endpoint when the pull request omits them", async () => {
    const transport = new StubTransport()
      .on("GET", PR_ONE, { json: wirePr({ labels: undefined }) })
      .on(
        "GET",
        sub("labels"),
        listBody([
          { name: "bot", active: true },
          { name: "old", active: false },
        ]),
      );
    const pr = await new AdoPullRequestReads(stubContext(transport)).get(PR);
    assert.deepEqual(pr.labels, ["bot"]);
  });

  it("fails rather than report no labels when the label read fails", async () => {
    const transport = new StubTransport()
      .on("GET", PR_ONE, { json: wirePr({ labels: undefined }) })
      .on("GET", sub("labels"), { error: new HostError("transient", "boom", 503) });
    assert.equal(
      kindOf(await rejection(new AdoPullRequestReads(stubContext(transport)).get(PR))),
      "transient",
    );
  });

  it("reports merged pull requests with their merge commit and marks forks", async () => {
    const transport = new StubTransport().on("GET", PR_ONE, {
      json: wirePr({
        status: "completed",
        closedDate: "2026-03-02T10:00:00Z",
        lastMergeCommit: { commitId: OTHER.toUpperCase() },
        forkSource: { repository: { id: "another-repository" } },
      }),
    });
    const pr = await new AdoPullRequestReads(stubContext(transport)).get(PR);
    assert.equal(pr.state, "merged");
    assert.equal(pr.mergedAt, "2026-03-02T10:00:00Z");
    assert.equal(pr.mergeCommit, OTHER);
    assert.equal(pr.headIsFork, true);
  });

  it("reads the source branch when no merge has been attempted, and fails when there is no head", async () => {
    const transport = new StubTransport()
      .on("GET", PR_ONE, { json: wirePr({ lastMergeSourceCommit: undefined }) })
      .on(
        "GET",
        new RegExp(`^${REPO_PATH}/refs\\?filter=heads%2Ffeature%2Fwidget&`, "u"),
        listBody([
          { name: "refs/heads/feature/widget-2", objectId: OTHER },
          { name: "refs/heads/feature/widget", objectId: HEAD },
        ]),
      );
    assert.equal((await new AdoPullRequestReads(stubContext(transport)).get(PR)).headSha, HEAD);
    const none = new StubTransport()
      .on("GET", PR_ONE, { json: wirePr({ lastMergeSourceCommit: undefined }) })
      .on("GET", /\/refs\?/u, listBody([]));
    assert.equal(
      kindOf(await rejection(new AdoPullRequestReads(stubContext(none)).get(PR))),
      "validation",
    );
  });

  it("rejects a response that is not a pull request, or not JSON", async () => {
    const wrong = new StubTransport().on("GET", PR_ONE, { json: { pullRequestId: "7" } });
    assert.equal(
      kindOf(await rejection(new AdoPullRequestReads(stubContext(wrong)).get(PR))),
      "validation",
    );
    const html = new StubTransport().on("GET", PR_ONE, { json: undefined, status: 203 });
    assert.equal(
      kindOf(await rejection(new AdoPullRequestReads(stubContext(html)).get(PR))),
      "validation",
    );
  });

  it("pages a list to the end and applies the filters the service supports", async () => {
    const transport = new StubTransport().on("GET", PR_LIST, (_request, path) => {
      const skip = Number(new URL(`https://x${path}`).searchParams.get("$skip"));
      const page = [
        [wirePr({ pullRequestId: 1 }), wirePr({ pullRequestId: 2 })],
        [wirePr({ pullRequestId: 3, labels: [] })],
      ];
      return listBody(page[skip / 2] ?? []);
    });
    const prs = new AdoPullRequestReads(stubContext(transport, { pageSize: 2 }));
    const found = await prs.list(REPO, {
      headBranch: "feature/widget",
      baseBranch: "main",
      label: "bot",
    });
    assert.deepEqual(
      found.map((p) => p.ref.number),
      [1, 2],
    );
    const first = new URL(`https://x${transport.paths()[0] ?? ""}`).searchParams;
    assert.equal(first.get("searchCriteria.status"), "active");
    assert.equal(first.get("searchCriteria.sourceRefName"), "refs/heads/feature/widget");
    assert.equal(first.get("searchCriteria.targetRefName"), "refs/heads/main");
    assert.equal(first.get("$top"), "2");
    assert.equal(first.get("api-version"), "7.1");
    assert.equal(transport.requests.length, 2);
  });

  it("throws truncated instead of returning part of a list", async () => {
    const transport = new StubTransport().on("GET", PR_LIST, listBody([wirePr(), wirePr()]));
    const prs = new AdoPullRequestReads(stubContext(transport, { pageSize: 2, maxPages: 3 }));
    assert.equal(kindOf(await rejection(prs.list(REPO))), "truncated");
    assert.equal(transport.requests.length, 3);
  });

  it("re-reads a listed pull request whose description was cut or whose labels are missing", async () => {
    const transport = new StubTransport()
      .on("GET", PR_LIST, listBody([wirePr({ description: "x".repeat(400) })]))
      .on("GET", PR_ONE, { json: wirePr({ description: "y".repeat(900) }) });
    const found = await new AdoPullRequestReads(stubContext(transport)).list(REPO, {
      state: "merged",
      updatedSince: "2026-03-01T00:00:00Z",
    });
    assert.equal(found[0]?.body.length, 900);
    const query = new URL(`https://x${transport.paths()[0] ?? ""}`).searchParams;
    assert.equal(query.get("searchCriteria.status"), "completed");
    assert.equal(query.get("searchCriteria.minTime"), "2026-03-01T00:00:00Z");
    assert.equal(query.get("searchCriteria.queryTimeRangeType"), "closed");
  });

  it("lists changed files of the newest iteration across pages", async () => {
    const transport = new StubTransport()
      .on("GET", sub("iterations"), listBody([{ id: 1 }, { id: 3 }, { id: 2 }]))
      .on("GET", sub("iterations/3/changes"), (_request, path) =>
        path.includes("$skip=0")
          ? {
              json: {
                changeEntries: [{ changeType: "add", item: { path: "/src/a.ts" } }],
                nextSkip: 1,
                nextTop: 1,
              },
            }
          : {
              json: {
                changeEntries: [
                  {
                    changeType: "edit, rename",
                    item: { path: "/src/c.ts" },
                    originalPath: "/src/b.ts",
                  },
                  { changeType: "edit", item: {} },
                ],
                nextSkip: 0,
                nextTop: 0,
              },
            },
      );
    const prs = new AdoPullRequestReads(stubContext(transport));
    assert.deepEqual(await prs.files(PR), [
      { path: "src/a.ts", status: "added" },
      { path: "src/c.ts", status: "renamed", previousPath: "src/b.ts" },
    ]);
    assert.deepEqual(await prs.size(PR), { changedFiles: 2, additions: null, deletions: null });
  });

  it("says a unified diff is unsupported instead of inventing one", async () => {
    const prs = new AdoPullRequestReads(stubContext(new StubTransport()));
    assert.equal(kindOf(await rejection(prs.diff(PR))), "unsupported");
  });
});

describe("azure devops conversation reads", () => {
  it("reads comments, threads and approvals from the thread list", async () => {
    const transport = new StubTransport()
      .on(
        "GET",
        sub("threads"),
        listBody([
          wireThread(5),
          wireThread(6, {
            status: "fixed",
            threadContext: { filePath: "/a.ts", rightFileStart: { line: 2 } },
          }),
        ]),
      )
      .on("GET", PR_ONE, {
        json: wirePr({
          reviewers: [
            { ...BOB, vote: -5 },
            { ...ALICE, vote: 10 },
          ],
        }),
      });
    const reads = new AdoConversationReads(stubContext(transport));
    assert.deepEqual(
      (await reads.comments({ kind: "pr", ...PR })).map((c) => c.id),
      ["5-1"],
    );
    assert.deepEqual(
      (await reads.threads(PR)).map((t) => [t.id, t.resolved, t.path]),
      [["6", true, "a.ts"]],
    );
    assert.equal((await reads.approvals(PR)).state, "changes_requested");
    assert.deepEqual(
      (await reads.reviews(PR)).map((r) => r.state),
      ["changes_requested", "approved"],
    );
  });

  it("fails closed when the thread list cannot be read", async () => {
    const transport = new StubTransport().on("GET", sub("threads"), {
      error: new HostError("forbidden", "no", 403),
    });
    assert.equal(
      kindOf(await rejection(new AdoConversationReads(stubContext(transport)).threads(PR))),
      "forbidden",
    );
  });

  it("throws truncated when the service signals that an unpaged list continues", async () => {
    const transport = new StubTransport().on("GET", sub("threads"), {
      ...listBody([wireThread(5)]),
      headers: { "x-ms-continuationtoken": "next" },
    });
    const reads = new AdoConversationReads(stubContext(transport));
    assert.equal(kindOf(await rejection(reads.threads(PR))), "truncated");
  });

  it("reads one comment, and returns null when it is deleted or gone", async () => {
    const target = { kind: "pr" as const, ...PR };
    const transport = new StubTransport()
      .on("GET", sub("threads/5/comments/2"), {
        json: { id: 2, author: BOB, content: "hi", publishedDate: "2026-03-01T11:00:00Z" },
      })
      .on("GET", sub("threads/5/comments/3"), { json: { id: 3, isDeleted: true } })
      .on("GET", sub("threads/5/comments/4"), { error: new HostError("not_found", "gone", 404) });
    const reads = new AdoConversationReads(stubContext(transport));
    assert.deepEqual(await reads.comment(REPO, "5-2", target), {
      id: "5-2",
      author: { login: "bob", id: BOB.id },
      body: "hi",
      createdAt: "2026-03-01T11:00:00Z",
    });
    assert.equal(await reads.comment(REPO, "5-3", target), null);
    assert.equal(await reads.comment(REPO, "5-4", target), null);
    assert.equal(kindOf(await rejection(reads.comment(REPO, "5-2"))), "validation");
    assert.equal(await reads.comment(REPO, "../9", target), null);
    assert.equal(await reads.comment(REPO, "999999999", target), null);
    assert.equal(
      kindOf(await rejection(reads.comments({ kind: "issue", repo: REPO, number: 1 }))),
      "unsupported",
    );
  });
});

describe("azure devops check reads", () => {
  const status = (state: string, name: string, extra: Record<string, unknown> = {}) => ({
    state,
    context: { name, genre: "ci" },
    ...extra,
  });
  const COMMIT_STATUSES = new RegExp(`^${REPO_PATH}/commits/${HEAD}/statuses\\?`, "u");
  const POLICIES = /^\/octo-org\/widgets-project\/_apis\/policy\/evaluations\?/u;

  it("combines commit statuses with the statuses and policies of the pull request at that head", async () => {
    const transport = new StubTransport()
      .on(
        "GET",
        COMMIT_STATUSES,
        listBody([status("succeeded", "build", { updatedDate: "2026-03-01T10:00:00Z" })]),
      )
      .on(
        "GET",
        PR_LIST,
        listBody([
          wirePr(),
          wirePr({ pullRequestId: 8, lastMergeSourceCommit: { commitId: OTHER } }),
        ]),
      )
      .on(
        "GET",
        sub("statuses"),
        listBody([
          status("failed", "build", { updatedDate: "2026-03-01T11:00:00Z", iterationId: 2 }),
          status("succeeded", "stale", { iterationId: 1 }),
          status("pending", "scan"),
        ]),
      )
      .on("GET", sub("iterations"), listBody([{ id: 1 }, { id: 2 }]))
      .on(
        "GET",
        POLICIES,
        listBody([
          {
            status: "approved",
            configuration: {
              id: 1,
              isEnabled: true,
              isBlocking: true,
              type: { displayName: "Build" },
            },
          },
        ]),
      );
    const ctx = stubContext(transport);
    const checks = await new AdoCheckReads(ctx, new AdoPullRequestReads(ctx)).atCommit(
      REPO,
      HEAD.toUpperCase(),
    );
    assert.deepEqual(
      checks.map((c) => [c.name, c.status, c.conclusion, c.source]),
      [
        ["ci/build", "completed", "failure", "pr-status"],
        ["ci/scan", "in_progress", undefined, "pr-status"],
        ["policy/Build", "completed", "success", "policy"],
      ],
    );
    const policyPath = transport.paths().find((p) => POLICIES.test(p)) ?? "";
    const query = new URL(`https://x${policyPath}`).searchParams;
    assert.equal(query.get("artifactId"), `vstfs:///CodeReview/CodeReviewId/${PROJECT_ID}/7`);
    assert.equal(query.get("api-version"), "7.1-preview.1");
    const statusPath = transport.paths()[0] ?? "";
    assert.ok(
      !statusPath.includes("latestOnly") &&
        statusPath.includes("top=100") &&
        statusPath.includes("skip=0"),
    );
  });

  it("returns only commit statuses when no open pull request has that head", async () => {
    const transport = new StubTransport()
      .on("GET", COMMIT_STATUSES, listBody([status("succeeded", "build")]))
      .on("GET", PR_LIST, listBody([wirePr({ lastMergeSourceCommit: { commitId: OTHER } })]));
    const ctx = stubContext(transport);
    const checks = await new AdoCheckReads(ctx, new AdoPullRequestReads(ctx)).atCommit(REPO, HEAD);
    assert.deepEqual(
      checks.map((c) => [c.name, c.source]),
      [["ci/build", "commit-status"]],
    );
    assert.equal(transport.requests.length, 2);
  });

  it("fails rather than report green when the policy read fails", async () => {
    const transport = new StubTransport()
      .on("GET", COMMIT_STATUSES, listBody([status("succeeded", "build")]))
      .on("GET", PR_LIST, listBody([wirePr()]))
      .on("GET", sub("statuses"), listBody([]))
      .on("GET", POLICIES, { error: new HostError("validation", "preview version rejected", 400) });
    const ctx = stubContext(transport);
    const reads = new AdoCheckReads(ctx, new AdoPullRequestReads(ctx));
    assert.equal(kindOf(await rejection(reads.atCommit(REPO, HEAD))), "validation");
  });

  it("reads the checks of one pull request, looking up the project id when the pull request omits it", async () => {
    const transport = new StubTransport()
      .on("GET", sub("statuses"), listBody([status("succeeded", "scan")]))
      .on("GET", PR_ONE, { json: wirePr({ repository: { id: "r", name: "widgets" } }) })
      .on("GET", new RegExp(`^${REPO_PATH}\\?`, "u"), {
        json: {
          id: "r",
          name: "widgets",
          defaultBranch: "refs/heads/main",
          project: { id: PROJECT_ID, name: "widgets-project" },
        },
      })
      .on("GET", POLICIES, listBody([]));
    const ctx = stubContext(transport);
    const checks = await new AdoCheckReads(ctx, new AdoPullRequestReads(ctx)).forPullRequest(PR);
    assert.deepEqual(
      checks.map((c) => c.name),
      ["ci/scan"],
    );
    assert.ok(
      transport.paths().some((p) => p.includes(encodeURIComponent(`CodeReviewId/${PROJECT_ID}/7`))),
    );
  });
});

describe("azure devops repository reads", () => {
  it("reads the default branch and a branch head, matching the ref name exactly", async () => {
    const transport = new StubTransport()
      .on("GET", new RegExp(`^${REPO_PATH}\\?`, "u"), {
        json: {
          id: "r",
          name: "widgets",
          defaultBranch: "refs/heads/main",
          project: { id: PROJECT_ID },
        },
      })
      .on(
        "GET",
        /\/refs\?filter=heads%2Fmain&/u,
        listBody([
          { name: "refs/heads/main-old", objectId: OTHER },
          { name: "refs/heads/main", objectId: HEAD.toUpperCase() },
        ]),
      )
      .on(
        "GET",
        /\/refs\?filter=heads%2Fgone&/u,
        listBody([{ name: "refs/heads/gone-2", objectId: OTHER }]),
      );
    const ctx = stubContext(transport);
    const repo = new AdoRepoReads(ctx, new AdoPullRequestReads(ctx));
    assert.equal(await repo.defaultBranch(REPO), "main");
    assert.equal(await repo.branchHead(REPO, "main"), HEAD);
    assert.equal(await repo.branchHead(REPO, "gone"), null);
  });

  it("throws truncated when a full page of refs hides whether the branch exists", async () => {
    const many = Array.from({ length: 1000 }, (_, i) => ({
      name: `refs/heads/main-${String(i)}`,
      objectId: OTHER,
    }));
    const transport = new StubTransport().on("GET", /\/refs\?/u, listBody(many));
    const ctx = stubContext(transport);
    const err = await rejection(
      new AdoRepoReads(ctx, new AdoPullRequestReads(ctx)).branchHead(REPO, "main"),
    );
    assert.equal(kindOf(err), "truncated");
  });

  it("builds URLs without credentials and encodes names", () => {
    const ctx = stubContext(new StubTransport());
    const repo = new AdoRepoReads(ctx, new AdoPullRequestReads(ctx));
    const spaced = { forgeId: "ado", slug: "octo-org/My%20Project/widgets" };
    assert.equal(repo.cloneUrl(spaced), "https://ado.example/octo-org/My%20Project/_git/widgets");
    assert.equal(
      repo.webUrl({ kind: "pr", ...PR }),
      "https://ado.example/octo-org/widgets-project/_git/widgets/pullrequest/7",
    );
    assert.equal(
      repo.webUrl({ kind: "commit", repo: REPO, sha: HEAD }),
      `https://ado.example/octo-org/widgets-project/_git/widgets/commit/${HEAD}`,
    );
    assert.equal(repo.prHeadRefspec(PR), null);
    assert.throws(() => repo.webUrl({ kind: "issue", repo: REPO, number: 1 }), HostError);
  });

  it("records the rate budget the service reports on a response", async () => {
    const transport = new StubTransport().on("GET", new RegExp(`^${REPO_PATH}\\?`, "u"), {
      json: {
        id: "r",
        name: "widgets",
        defaultBranch: "refs/heads/main",
        project: { id: PROJECT_ID },
      },
      headers: { "x-ratelimit-limit": "200", "x-ratelimit-remaining": "40", "retry-after": "10" },
    });
    const ctx = stubContext(transport);
    assert.equal(ctx.client.lastBudget(), null);
    await new AdoRepoReads(ctx, new AdoPullRequestReads(ctx)).defaultBranch(REPO);
    assert.deepEqual(ctx.client.lastBudget(), {
      bucket: "azure-devops",
      remaining: 40,
      limit: 200,
      resetAt: new Date("2026-03-01T12:00:10Z"),
    });
  });
});

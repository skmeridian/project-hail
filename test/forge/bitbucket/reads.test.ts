import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  BITBUCKET_CAPABILITIES,
  createBitbucketReads,
} from "../../../src/forge/bitbucket/index.js";
import type { BitbucketReads } from "../../../src/forge/bitbucket/index.js";
import { bareUuid } from "../../../src/forge/bitbucket/wire.js";
import { HostError, isHostError } from "../../../src/forge/types.js";
import { ALICE, BASE, BOB, BOT, HEAD, HEAD_SHORT, MERGE, PR, REPO } from "./fixtures.js";
import { account, comment, commit, page, pullRequest, repository } from "./fixtures.js";
import { API, StubTransport } from "./stubTransport.js";

const PULL = `${BASE}/pullrequests/7`;
const LIST_TAIL = "pagelen=50&fields=%2Bvalues.reviewers%2C%2Bvalues.participants";
const rejectsWith = (kind: HostError["kind"]) => (err: unknown) => isHostError(err, kind);

function reads(transport: StubTransport, botUuid: string | undefined = BOT): BitbucketReads {
  transport.on(`GET ${BASE}/commit/${HEAD_SHORT}`, commit());
  return createBitbucketReads({
    transport,
    options: { forgeId: "bb", defaultForgeId: "main", ...(botUuid ? { botUuid } : {}) },
    credentials: { bot: { type: "access-token", token: "invented-bot-value" } },
  });
}

describe("bitbucket capabilities", () => {
  it("declares no labels, an emulated head guard and unbound approvals", () => {
    assert.equal(BITBUCKET_CAPABILITIES.labels, false);
    assert.equal(BITBUCKET_CAPABILITIES.mergeHeadGuard, "emulated");
    assert.equal(BITBUCKET_CAPABILITIES.approvals, "unbound");
    assert.equal(BITBUCKET_CAPABILITIES.reviewerRequest, true);
    assert.equal(BITBUCKET_CAPABILITIES.threadResolve, true);
    assert.equal(BITBUCKET_CAPABILITIES.webhookAuth, "hmac-sha256");
    assert.equal("labels" in reads(new StubTransport()), false);
  });
});

describe("bitbucket pull request reads", () => {
  it("maps a pull request and resolves the abbreviated head to a full commit id", async () => {
    const transport = new StubTransport().on(`GET ${PULL}`, pullRequest());
    const pull = await reads(transport).prs.get(PR);
    assert.deepEqual(pull, {
      ref: PR,
      hostId: "7",
      state: "open",
      draft: false,
      title: "Add a widget",
      body: "Adds the widget.",
      author: { login: ALICE, id: bareUuid(ALICE), isBot: false },
      headBranch: "feature/widget",
      headSha: HEAD,
      headIsFork: false,
      baseBranch: "main",
      labels: [],
      requestedReviewers: [{ login: BOT, id: bareUuid(BOT), isBot: true }],
      updatedAt: "2026-01-02T00:00:00.000000+00:00",
      url: "https://bitbucket.org/octo-org/widgets/pull-requests/7",
    });
  });

  it("names the repository by the same id as stableId", async () => {
    const uuid = "{4E900000-0000-4000-8000-00000000000B}";
    const destination = {
      branch: { name: "main" },
      commit: { hash: "c0ffee000000" },
      repository: { ...repository(), uuid },
    };
    const transport = new StubTransport().on(`GET ${PULL}`, pullRequest({ destination }));
    const { ref } = await reads(transport).prs.get(PR);
    assert.deepEqual(ref, { ...PR, repo: { ...PR.repo, id: bareUuid(uuid) } });
  });

  it("marks a fork head and resolves its commit in the source repository", async () => {
    const source = {
      branch: { name: "patch" },
      commit: { hash: HEAD_SHORT },
      repository: repository("mallory/widgets"),
    };
    const transport = new StubTransport()
      .on(`GET ${PULL}`, pullRequest({ source }))
      .on(`GET /repositories/mallory/widgets/commit/${HEAD_SHORT}`, commit());
    const pull = await reads(transport).prs.get(PR);
    assert.equal(pull.headIsFork, true);
    assert.equal(pull.headSha, HEAD);
  });

  it("maps merged and declined states, with the full merge commit", async () => {
    const merged = pullRequest({
      state: "MERGED",
      merge_commit: { hash: MERGE.slice(0, 12) },
      closed_on: "2026-01-03T00:00:00+00:00",
    });
    const transport = new StubTransport()
      .on(`GET ${PULL}`, merged, pullRequest({ state: "SUPERSEDED" }), pullRequest({ state: "??" }))
      .on(`GET ${BASE}/commit/${MERGE.slice(0, 12)}`, commit(MERGE));
    const host = reads(transport);
    const first = await host.prs.get(PR);
    assert.equal(first.state, "merged");
    assert.equal(first.mergeCommit, MERGE);
    assert.equal(first.mergedAt, "2026-01-03T00:00:00+00:00");
    assert.equal((await host.prs.get(PR)).state, "closed");
    await assert.rejects(host.prs.get(PR), rejectsWith("validation"));
  });

  it("lists with native states and a filter query, and re-reads entries without reviewers", async () => {
    const q = encodeURIComponent(
      'source.branch.name = "feature/widget" AND updated_on >= 2026-01-01T00:00:00.000Z',
    );
    const sparse = { ...pullRequest({ id: 8 }), reviewers: undefined };
    const transport = new StubTransport()
      .on(
        `GET ${BASE}/pullrequests?state=DECLINED&state=SUPERSEDED&q=${q}&${LIST_TAIL}`,
        page([pullRequest(), sparse]),
      )
      .on(`GET ${BASE}/pullrequests/8`, pullRequest({ id: 8 }));
    const list = await reads(transport).prs.list(REPO, {
      state: "closed",
      headBranch: "feature/widget",
      updatedSince: "2026-01-01T00:00:00Z",
    });
    assert.deepEqual(
      list.map((pull) => [pull.ref.number, pull.requestedReviewers.length]),
      [
        [7, 1],
        [8, 1],
      ],
    );
    assert.ok(transport.calls().includes(`GET ${BASE}/pullrequests/8`));
  });

  it("refuses a label filter and a filter value that could escape the query", async () => {
    const host = reads(new StubTransport());
    await assert.rejects(host.prs.list(REPO, { label: "bot" }), rejectsWith("unsupported"));
    await assert.rejects(
      host.prs.list(REPO, { baseBranch: 'main" OR id > "0' }),
      rejectsWith("validation"),
    );
  });

  it("reads mergeability and never reports an unevaluated check as clean", async () => {
    const check = (over: Record<string, unknown>): Record<string, unknown> => ({
      type: "git_mergeability_check",
      status: "PASSED",
      required: true,
      blocking: false,
      reason: "clean",
      ...over,
    });
    const approvals = {
      type: "standard_merge_check",
      status: "FAILED",
      required: true,
      blocking: true,
      check: { kind: "minimum_approvals" },
    };
    const transport = new StubTransport().on(
      `GET ${PULL}/mergeability/checks`,
      { values: [check({})] },
      { values: [check({ status: "FAILED", blocking: true, reason: "conflicts" }), approvals] },
      { values: [check({ status: "UNKNOWN", reason: undefined })] },
      { values: [] },
    );
    const host = reads(transport);
    assert.deepEqual(await host.prs.mergeability(PR), { conflicts: "none", hostVerdict: "clean" });
    assert.deepEqual(await host.prs.mergeability(PR), {
      conflicts: "conflicting",
      hostVerdict: "blocked",
      raw: "git_mergeability_check,minimum_approvals",
    });
    assert.deepEqual(await host.prs.mergeability(PR), {
      conflicts: "unknown",
      hostVerdict: "unknown",
    });
    assert.equal((await host.prs.mergeability(PR)).conflicts, "unknown");
  });

  it("reads size and files from every diffstat page", async () => {
    const transport = new StubTransport()
      .on(
        `GET ${PULL}/diffstat`,
        page(
          [{ status: "added", lines_added: 10, lines_removed: 0, new: { path: "src/a.ts" } }],
          `${API}${BASE}/diffstat/x?page=2`,
        ),
      )
      .on(
        `GET ${BASE}/diffstat/x?page=2`,
        page([
          {
            status: "renamed",
            lines_added: 1,
            lines_removed: 2,
            old: { path: "docs/old.md" },
            new: { path: "docs/new.md" },
          },
          { status: "removed", lines_added: 0, lines_removed: 5, old: { path: "src/b.ts" } },
        ]),
      );
    const host = reads(transport);
    assert.deepEqual(await host.prs.size(PR), { changedFiles: 3, additions: 11, deletions: 7 });
    assert.deepEqual(await host.prs.files(PR), [
      { path: "src/a.ts", status: "added" },
      { path: "docs/new.md", status: "renamed", previousPath: "docs/old.md" },
      { path: "src/b.ts", status: "removed" },
    ]);
  });

  it("returns the diff text untouched, CRLF included", async () => {
    const diff = "diff --git a/x b/x\r\n+line\r\n";
    const transport = new StubTransport().on(`GET ${PULL}/diff`, diff);
    assert.equal(await reads(transport).prs.diff(PR), diff);
    await assert.rejects(
      reads(transport).prs.diff({ repo: REPO, number: 0 }),
      rejectsWith("validation"),
    );
  });
});

describe("bitbucket comments, threads and approvals", () => {
  const inline = { path: "src/a.ts", from: null, to: 12 };
  const discussion = page([
    comment(1),
    comment(2, { inline, resolution: { type: "comment_resolution", user: account(BOB) } }),
    comment(3, { parent: { id: 2 }, user: account(BOB) }),
    comment(4, { parent: { id: 3 }, pending: true }),
    comment(5, { parent: { id: 1 } }),
    comment(6, { inline: { path: "src/b.ts", from: 3, to: null } }),
    comment(7, { inline, deleted: true }),
    comment(8, { parent: { id: 7 } }),
  ]);
  const target = { kind: "pr", ...PR } as const;

  it("splits one comment collection into conversation and inline threads", async () => {
    const transport = new StubTransport().on(`GET ${PULL}/comments?pagelen=50`, discussion);
    const host = reads(transport);
    assert.deepEqual(
      (await host.comments.list(target)).map((c) => c.id),
      ["1", "5"],
    );
    const threads = await host.threads.list(PR);
    assert.deepEqual(
      threads.map((t) => [t.id, t.resolved, t.path, t.line, t.replies.length]),
      [
        ["2", true, "src/a.ts", 12, 2],
        ["6", false, "src/b.ts", 3, 0],
      ],
    );
    assert.deepEqual(threads[0]?.resolvedBy, { login: BOB, id: bareUuid(BOB), isBot: false });
    assert.equal(threads[1]?.resolvedBy, undefined);
    assert.deepEqual(threads[0]?.replies, [
      {
        ...{ id: "3", createdAt: "2026-01-04T00:00:00.000000+00:00" },
        author: { login: BOB, id: bareUuid(BOB), isBot: false },
        body: "comment 3",
        published: true,
        edited: false,
      },
      {
        ...{ id: "4", createdAt: "2026-01-05T00:00:00.000000+00:00" },
        author: { login: ALICE, id: bareUuid(ALICE), isBot: false },
        body: "comment 4",
        published: false,
        edited: false,
      },
    ]);
  });

  it("filters conversation comments by time and rejects an unreadable time", async () => {
    const transport = new StubTransport().on(`GET ${PULL}/comments?pagelen=50`, discussion);
    const host = reads(transport);
    const since = await host.comments.list(target, { since: "2026-01-03T00:00:00Z" });
    assert.deepEqual(
      since.map((c) => c.id),
      ["5"],
    );
    await assert.rejects(host.comments.list(target, { since: "soon" }), rejectsWith("validation"));
  });

  it("throws truncated when the comment list cannot be read whole", async () => {
    const transport = new StubTransport().on(
      `GET ${PULL}/comments?pagelen=50`,
      page([comment(1)], `${API}${PULL}/comments?pagelen=50`),
    );
    const host = createBitbucketReads({
      transport,
      options: { forgeId: "bb", defaultForgeId: "bb", maxPages: 2 },
      credentials: { bot: { type: "access-token", token: "invented-bot-value" } },
    });
    await assert.rejects(host.threads.list(PR), rejectsWith("truncated"));
  });

  it("gets one comment, null when gone or deleted, and needs the pull request", async () => {
    const transport = new StubTransport()
      .on(`GET ${PULL}/comments/1`, comment(1), comment(1, { deleted: true }))
      .on(`GET ${PULL}/comments/2`, new HostError("not_found", "HTTP 404", 404));
    const host = reads(transport);
    assert.equal((await host.comments.get(REPO, "1", target))?.body, "comment 1");
    assert.equal(await host.comments.get(REPO, "1", target), null);
    assert.equal(await host.comments.get(REPO, "2", target), null);
    await assert.rejects(host.comments.get(REPO, "1"), rejectsWith("validation"));
    await assert.rejects(host.comments.get(REPO, "1/../2", target), rejectsWith("validation"));
    await assert.rejects(
      host.comments.list({ kind: "issue", repo: REPO, number: 1 }),
      rejectsWith("unsupported"),
    );
  });

  it("reads approvals from participants and binds none of them to a commit", async () => {
    const participant = (uuid: string, state: string | null): Record<string, unknown> => ({
      type: "participant",
      user: account(uuid),
      role: "REVIEWER",
      approved: state === "approved",
      state,
      participated_on: "2026-01-02T00:00:00+00:00",
    });
    const transport = new StubTransport().on(
      `GET ${PULL}`,
      pullRequest({ participants: [participant(ALICE, "approved"), participant(BOT, null)] }),
      pullRequest({
        participants: [participant(ALICE, "approved"), participant(BOB, "changes_requested")],
      }),
      pullRequest({ participants: undefined }),
    );
    const host = reads(transport);
    const approved = await host.reviews.approvals(PR);
    assert.equal(approved.state, "approved");
    assert.equal(approved.approvers.length, 1);
    assert.equal("commit" in (approved.approvers[0] ?? {}), false);
    const reviews = await host.reviews.list(PR);
    assert.deepEqual(
      reviews.map((r) => [r.id, r.state]),
      [
        ["11111111-1111-4111-8111-111111111111.approved", "approved"],
        ["22222222-2222-4222-8222-222222222222.changes_requested", "changes_requested"],
      ],
    );
    await assert.rejects(host.reviews.approvals(PR), rejectsWith("validation"));
  });
});

describe("bitbucket checks, repository and identity", () => {
  const status = (key: string, state: string, updated: string): Record<string, unknown> => ({
    type: "build",
    key,
    name: `${key} #1`,
    state,
    url: "https://ci.example/run/1",
    updated_on: updated,
  });

  it("maps build statuses to checks, latest per key, unknown never success", async () => {
    const transport = new StubTransport().on(
      `GET ${BASE}/commit/${HEAD}/statuses?pagelen=50`,
      page([
        status("build", "FAILED", "2026-01-01T00:00:00+00:00"),
        status("build", "SUCCESSFUL", "2026-01-02T00:00:00+00:00"),
        status("lint", "INPROGRESS", "2026-01-01T00:00:00+00:00"),
        status("deploy", "STOPPED", "2026-01-01T00:00:00+00:00"),
        status("odd", "SOMETHING_NEW", "2026-01-01T00:00:00+00:00"),
      ]),
    );
    const checks = await reads(transport).checks.atCommit(REPO, HEAD);
    assert.deepEqual(
      checks.map((c) => [c.name, c.status, c.conclusion]),
      [
        ["build", "completed", "success"],
        ["lint", "in_progress", undefined],
        ["deploy", "completed", "cancelled"],
        ["odd", "completed", "unknown"],
      ],
    );
    await assert.rejects(
      reads(new StubTransport()).checks.atCommit(REPO, "main"),
      rejectsWith("validation"),
    );
  });

  it("reads the repository's immutable id in one spelling, and refuses anything else", async () => {
    const uuid = "4e900000-0000-4000-8000-00000000000a";
    const read = (body: unknown): Promise<string> | undefined =>
      reads(new StubTransport().on(`GET ${BASE}`, body)).repo.stableId?.(REPO);
    assert.equal(await read({ type: "repository", uuid: `{${uuid.toUpperCase()}}` }), uuid);
    await assert.rejects(async () => read({ type: "repository" }), rejectsWith("validation"));
  });

  it("reads the default branch and a branch head, null when the branch is gone", async () => {
    const transport = new StubTransport()
      .on(`GET ${BASE}`, { type: "repository", mainbranch: { name: "main" } })
      .on(`GET ${BASE}/refs/branches/feature/wid%20get`, { name: "x", target: { hash: HEAD } })
      .on(`GET ${BASE}/refs/branches/gone`, new HostError("not_found", "HTTP 404", 404))
      .on(`GET ${BASE}/refs/branches/down`, new HostError("transient", "HTTP 503", 503));
    const host = reads(transport);
    assert.equal(await host.repo.defaultBranch(REPO), "main");
    assert.equal(await host.repo.branchHead(REPO, "feature/wid get"), HEAD);
    assert.equal(await host.repo.branchHead(REPO, "gone"), null);
    await assert.rejects(host.repo.branchHead(REPO, "down"), rejectsWith("transient"));
  });

  it("builds URLs with no credentials in them", () => {
    const host = reads(new StubTransport());
    assert.equal(host.repo.cloneUrl(REPO), "https://bitbucket.org/octo-org/widgets.git");
    assert.equal(host.repo.prHeadRefspec(PR), null);
    assert.equal(
      host.repo.webUrl({ kind: "pr", ...PR }),
      "https://bitbucket.org/octo-org/widgets/pull-requests/7",
    );
    assert.equal(
      host.repo.webUrl({ kind: "commit", repo: REPO, sha: HEAD }),
      `https://bitbucket.org/octo-org/widgets/commits/${HEAD}`,
    );
  });

  it("knows the bot from configuration without calling the API", async () => {
    const transport = new StubTransport();
    const host = reads(transport);
    assert.deepEqual(await host.identity.whoami(), { login: BOT, id: bareUuid(BOT) });
    assert.equal(host.identity.isSelf(BOT.toUpperCase()), true);
    assert.equal(host.identity.isSelf(BOT.slice(1, -1)), true);
    assert.equal(host.identity.isSelf(ALICE), false);
    assert.equal(host.identity.isBotAccount({ login: ALICE, isBot: true }), true);
    assert.equal(host.identity.isBotAccount({ login: ALICE }), false);
    // An account that carries an id is the bot exactly when the id is the bot's.
    assert.equal(host.identity.isBotAccount({ login: BOT, id: bareUuid(ALICE) }), false);
    assert.equal(host.identity.isBotAccount({ login: ALICE, id: bareUuid(BOT) }), true);
    assert.deepEqual(await host.identity.rateBudget(), []);
    assert.equal(transport.requests.length, 0);
  });

  it("learns the bot from the current-user endpoint when it is not configured", async () => {
    const transport = new StubTransport().on("GET /user", account(BOT));
    const host = reads(transport, "");
    assert.equal(host.identity.isSelf(BOT), false);
    assert.equal((await host.identity.whoami()).login, BOT);
    assert.equal(host.identity.isSelf(BOT), true);
  });

  it("hands git credentials to the host with the documented static user name", async () => {
    const host = reads(new StubTransport());
    assert.deepEqual(await host.identity.gitCredentials(REPO), {
      username: "x-token-auth",
      password: "invented-bot-value",
    });
    await assert.rejects(host.identity.gitCredentials(REPO, "operator"), rejectsWith("forbidden"));
  });
});

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createGitLabApi } from "../../../src/forge/gitlab/api.js";
import * as reads from "../../../src/forge/gitlab/reads.js";
import { HostError } from "../../../src/forge/types.js";
import {
  MR,
  PROJECT,
  SHA_A,
  SHA_B,
  discussion,
  mergeRequest,
  note,
  pr,
  repo,
  user,
} from "./fixtures.js";
import { StubTransport, ok, okText } from "./stubTransport.js";

const INSTANCE = "https://gitlab.example";
const kind = (expected: string) => (err: unknown) =>
  err instanceof HostError && err.kind === expected;
const apiOver = (transport: StubTransport): ReturnType<typeof createGitLabApi> =>
  createGitLabApi({ transport, instance: INSTANCE, forgeId: "gl" });
const target = { kind: "pr", ...pr } as const;

describe("gitlab merge request reads", () => {
  it("maps a merge request to a pull request", async () => {
    const transport = new StubTransport().on("GET", MR, ok(mergeRequest()));
    const got = await reads.gitlabPullRequestReads(apiOver(transport)).get(pr);
    assert.deepEqual(got, {
      ref: { ...pr, repo: { ...pr.repo, id: "31" } },
      hostId: "9001",
      state: "open",
      draft: false,
      title: "Add a widget",
      body: "Adds the widget.",
      author: { login: "alice", id: "11" },
      headBranch: "feature/widget",
      headSha: SHA_A,
      headIsFork: false,
      baseBranch: "main",
      labels: ["bot"],
      requestedReviewers: [{ login: "project_31_bot_0a1b2c3d4e5f", id: "1", isBot: true }],
      updatedAt: "2026-01-02T03:04:05.000Z",
      url: "https://gitlab.example/octo-group/tools/widgets/-/merge_requests/7",
    });
    assert.deepEqual(transport.requests[0]?.repo, repo);
  });

  it("maps merged, locked, draft and fork states, and refuses a headless one", async () => {
    const merged = mergeRequest({
      state: "merged",
      merged_at: "2026-01-03T00:00:00Z",
      merge_commit_sha: SHA_B,
      source_project_id: 99,
      draft: true,
      description: null,
    });
    const transport = new StubTransport().on(
      "GET",
      MR,
      ok(merged),
      ok(mergeRequest({ state: "locked" })),
      ok(mergeRequest({ sha: null })),
      ok(mergeRequest({ state: "odd" })),
    );
    const prs = reads.gitlabPullRequestReads(apiOver(transport));
    const first = await prs.get(pr);
    assert.deepEqual(
      [first.state, first.mergedAt, first.mergeCommit, first.headIsFork, first.draft, first.body],
      ["merged", "2026-01-03T00:00:00Z", SHA_B, true, true, ""],
    );
    assert.equal((await prs.get(pr)).state, "open");
    await assert.rejects(prs.get(pr), kind("validation"));
    await assert.rejects(prs.get(pr), kind("validation"));
  });

  it("lists with the documented filters, newest update first", async () => {
    const path = `${PROJECT}/merge_requests`;
    const transport = new StubTransport().on("GET", path, ok([mergeRequest()]));
    const prs = reads.gitlabPullRequestReads(apiOver(transport));
    const filter = {
      state: "all",
      headBranch: "f",
      baseBranch: "main",
      label: "bot",
      updatedSince: "2026-01-01T00:00:00Z",
    } as const;
    assert.equal((await prs.list(repo, filter)).length, 1);
    assert.deepEqual(Object.fromEntries(transport.query(0)), {
      state: "all",
      source_branch: "f",
      target_branch: "main",
      labels: "bot",
      updated_after: "2026-01-01T00:00:00Z",
      order_by: "updated_at",
      sort: "desc",
      per_page: "100",
    });
    await prs.list(repo);
    assert.equal(transport.query(1).get("state"), "opened");
  });

  it("reports mergeability without guessing while GitLab is undecided", async () => {
    const transport = new StubTransport().on(
      "GET",
      MR,
      ok(mergeRequest({ diverged_commits_count: 2 })),
      ok(mergeRequest({ detailed_merge_status: "checking" })),
      ok(mergeRequest({ detailed_merge_status: "conflict", has_conflicts: true })),
      ok(mergeRequest({ detailed_merge_status: "discussions_not_resolved" })),
      ok(mergeRequest({ detailed_merge_status: "something_new" })),
    );
    const prs = reads.gitlabPullRequestReads(apiOver(transport));
    assert.deepEqual(await prs.mergeability(pr), {
      conflicts: "none",
      behindBase: true,
      hostVerdict: "clean",
      raw: "mergeable",
    });
    assert.equal(transport.query(0).get("include_diverged_commits_count"), "true");
    assert.deepEqual(await prs.mergeability(pr), {
      conflicts: "unknown",
      hostVerdict: "unknown",
      raw: "checking",
    });
    assert.equal((await prs.mergeability(pr)).conflicts, "conflicting");
    assert.equal((await prs.mergeability(pr)).hostVerdict, "blocked");
    assert.equal((await prs.mergeability(pr)).hostVerdict, "blocked");
  });

  it("returns every changed file, or truncated", async () => {
    const diffs = [
      { old_path: "a.ts", new_path: "a.ts", diff: "@@ -1 +1 @@\n-a\n+b\n", new_file: false },
      { old_path: "old.ts", new_path: "new.ts", diff: "", renamed_file: true },
      { old_path: "big.ts", new_path: "big.ts", diff: "@@ part", too_large: true },
      { old_path: "n.ts", new_path: "n.ts", diff: "@@ +1 @@\n+n\n", new_file: true },
      { old_path: "d.ts", new_path: "d.ts", diff: "@@ -1 @@\n-d\n", deleted_file: true },
    ];
    const transport = new StubTransport()
      .on("GET", MR, ok(mergeRequest({ changes_count: "5" })))
      .on("GET", `${MR}/diffs`, ok(diffs));
    const prs = reads.gitlabPullRequestReads(apiOver(transport));
    assert.deepEqual(await prs.files(pr), [
      { path: "a.ts", status: "modified", patch: "@@ -1 +1 @@\n-a\n+b\n" },
      { path: "new.ts", status: "renamed", previousPath: "old.ts" },
      { path: "big.ts", status: "modified" },
      { path: "n.ts", status: "added", patch: "@@ +1 @@\n+n\n" },
      { path: "d.ts", status: "removed", patch: "@@ -1 @@\n-d\n" },
    ]);
    assert.deepEqual(await prs.size(pr), { changedFiles: 5, additions: null, deletions: null });

    transport.on("GET", MR, ok(mergeRequest({ changes_count: "6" })));
    await assert.rejects(prs.files(pr), kind("truncated"));
    transport.on("GET", MR, ok(mergeRequest({ changes_count: "1000+" })));
    await assert.rejects(prs.files(pr), kind("truncated"));
    await assert.rejects(prs.size(pr), kind("truncated"));
  });

  it("reads the raw diff as text and validates the number", async () => {
    const transport = new StubTransport().on(
      "GET",
      `${MR}/raw_diffs`,
      okText("diff --git a/a b/a\n"),
    );
    const prs = reads.gitlabPullRequestReads(apiOver(transport));
    assert.equal(await prs.diff(pr), "diff --git a/a b/a\n");
    await assert.rejects(async () => prs.get({ repo, number: 0 }), kind("validation"));
  });
});

describe("gitlab comments and threads", () => {
  const position = {
    head_sha: SHA_A,
    old_path: "src/a.ts",
    new_path: "src/a.ts",
    old_line: null,
    new_line: 12,
  };
  const discussions = [
    discussion(
      "d1",
      [note(1, { body: "bot:review", updated_at: "2026-01-05T00:00:00.000Z" })],
      true,
    ),
    discussion("d2", [note(2, { system: true, body: "added 1 commit" })], true),
    discussion("d3", [
      note(3, {
        type: "DiffNote",
        resolvable: true,
        resolved: false,
        position,
        author: user("carol"),
      }),
      note(4, { type: "DiffNote", resolvable: true, resolved: false, body: "fixed" }),
    ]),
    discussion("d4", [
      note(5, {
        ...{ type: "DiscussionNote", resolvable: true, resolved: true, resolved_by: user("carol") },
      }),
    ]),
    discussion("d5", [
      note(6, { resolvable: true, resolved: true }),
      note(7, { resolvable: true, resolved: false }),
    ]),
  ];

  it("returns conversation comments only, oldest first, filtered by time", async () => {
    const transport = new StubTransport().on("GET", `${MR}/discussions`, ok(discussions));
    const comments = reads.gitlabCommentReads(apiOver(transport));
    const all = await comments.list(target);
    assert.deepEqual(
      all.map((c) => [c.id, c.author.login, c.body]),
      [["1", "bob", "bot:review"]],
    );
    assert.equal((await comments.list(target, { since: "2026-01-04T00:00:00Z" })).length, 1);
    assert.equal((await comments.list(target, { since: "2026-01-06T00:00:00Z" })).length, 0);
    await assert.rejects(comments.list(target, { since: "yesterday" }), kind("validation"));
  });

  it("orders comments oldest first whatever order the discussions came in", async () => {
    const late = note(9, { created_at: "2026-01-03T00:00:00.000Z" });
    const early = note(8, { created_at: "2026-01-01T00:00:00.000Z" });
    const shuffled = [discussion("x", [late], true), discussion("y", [early], true)];
    const transport = new StubTransport().on("GET", `${MR}/discussions`, ok(shuffled));
    const all = await reads.gitlabCommentReads(apiOver(transport)).list(target);
    assert.deepEqual(
      all.map((c) => c.id),
      ["8", "9"],
    );
  });

  it("reads issue comments from the notes list without system notes", async () => {
    const path = `${PROJECT}/issues/3/notes`;
    const transport = new StubTransport().on("GET", path, ok([note(1), note(2, { system: true })]));
    const comments = reads.gitlabCommentReads(apiOver(transport));
    assert.equal((await comments.list({ kind: "issue", repo, number: 3 })).length, 1);
    assert.equal(transport.query(0).get("sort"), "asc");
  });

  it("gets one note, null when it is gone, and needs the target", async () => {
    const transport = new StubTransport()
      .on("GET", `${MR}/notes/1`, ok(note(1)))
      .on("GET", `${MR}/notes/2`, new HostError("not_found", "gone", 404))
      .on("GET", `${MR}/notes/3`, new HostError("forbidden", "no", 403));
    const comments = reads.gitlabCommentReads(apiOver(transport));
    assert.equal((await comments.get(repo, "1", target))?.id, "1");
    assert.equal(await comments.get(repo, "2", target), null);
    await assert.rejects(comments.get(repo, "3", target), kind("forbidden"));
    await assert.rejects(comments.get(repo, "1"), kind("unsupported"));
    await assert.rejects(comments.get(repo, "1/../../x", target), kind("validation"));
  });

  it("maps resolvable discussions to review threads", async () => {
    const transport = new StubTransport().on("GET", `${MR}/discussions`, ok(discussions));
    const threads = await reads.gitlabThreadReads(apiOver(transport)).list(pr);
    assert.deepEqual(
      threads.map((t) => [t.id, t.resolved]),
      [
        ["d3", false],
        ["d4", true],
        ["d5", false],
      ],
    );
    assert.deepEqual(threads[1]?.resolvedBy, { login: "carol", id: "13" });
    assert.deepEqual(threads[0], {
      id: "d3",
      resolved: false,
      path: "src/a.ts",
      line: 12,
      author: { login: "carol", id: "13" },
      body: "note 3",
      createdAt: "2026-01-02T00:00:00.000Z",
      edited: false,
      reviewCommit: SHA_A,
      replies: [
        {
          ...{ id: "4", createdAt: "2026-01-02T00:00:00.000Z" },
          ...{ author: { login: "bob", id: "12" }, body: "fixed", published: true, edited: false },
        },
      ],
    });
    assert.deepEqual([threads[1]?.path, threads[1]?.line], [null, null]);
  });

  it("fails the thread list rather than return part of it", async () => {
    const transport = new StubTransport().on(
      "GET",
      `${MR}/discussions`,
      ok([], { "x-next-page": "2" }),
    );
    const api = createGitLabApi({ transport, instance: INSTANCE, forgeId: "gl", maxPages: 2 });
    await assert.rejects(reads.gitlabThreadReads(api).list(pr), kind("truncated"));
  });
});

describe("gitlab approvals", () => {
  const approvedBy = [{ user: user("bob"), approved_at: "2026-01-02T00:00:00Z" }];
  const reviewer = (username: string, state: string): object => ({
    user: user(username),
    state,
    created_at: "2026-01-01T00:00:00Z",
  });
  const script = (approvals: object, reviewers: object[]): reads.ReviewReads =>
    reads.gitlabReviewReads(
      apiOver(
        new StubTransport()
          .on("GET", `${MR}/approvals`, ok(approvals))
          .on("GET", `${MR}/reviewers`, ok(reviewers)),
      ),
    );

  it("normalises the verdict and never binds an approval to a commit", async () => {
    const approved = await script({ approved: true, approved_by: approvedBy }, []).approvals(pr);
    assert.deepEqual(approved, {
      state: "approved",
      approvers: [
        { approver: { login: "bob", id: "12" }, state: "approved", at: "2026-01-02T00:00:00Z" },
      ],
    });
    const noRules = await script({ approved: true, approved_by: [] }, []).approvals(pr);
    assert.equal(noRules.state, "none");
    const needed = await script(
      { approved: false, approvals_left: 1, approved_by: [] },
      [],
    ).approvals(pr);
    assert.equal(needed.state, "review_required");
    const none = await script({ approved: false, approved_by: [] }, []).approvals(pr);
    assert.equal(none.state, "none");
  });

  it("lets a requested change outweigh approvals", async () => {
    const reviewers = [reviewer("carol", "requested_changes"), reviewer("dave", "reviewed")];
    const service = script({ approved: true, approved_by: approvedBy }, reviewers);
    const summary = await service.approvals(pr);
    assert.equal(summary.state, "changes_requested");
    assert.deepEqual(
      summary.approvers.map((a) => [a.approver.login, a.state]),
      [
        ["bob", "approved"],
        ["carol", "changes_requested"],
      ],
    );
    assert.deepEqual(
      (await service.list(pr)).map((r) => [r.id, r.state, r.commit]),
      [
        ["approval:bob", "approved", undefined],
        ["reviewer:carol", "changes_requested", undefined],
        ["reviewer:dave", "commented", undefined],
      ],
    );
  });

  it("fails when the approvals answer is unreadable", async () => {
    await assert.rejects(
      script({ approved_by: [{ user: {} }] }, []).approvals(pr),
      kind("validation"),
    );
  });
});

describe("gitlab checks", () => {
  const status = (id: number, name: string, value: string, extra: object = {}): object => ({
    id,
    sha: SHA_A,
    name,
    status: value,
    target_url: `https://ci.example/${String(id)}`,
    ...extra,
  });

  it("maps statuses, keeps the newest per name and never invents success", async () => {
    const path = `${PROJECT}/repository/commits/${SHA_A}/statuses`;
    const transport = new StubTransport().on(
      "GET",
      path,
      ok([
        status(1, "build", "failed"),
        status(5, "build", "success", { finished_at: "2026-01-02T00:00:00Z", pipeline_id: 88 }),
        status(2, "lint", "failed", { allow_failure: true }),
        status(3, "deploy", "manual"),
        status(4, "test", "running"),
        status(6, "queue", "waiting_for_resource"),
        status(7, "external/scan", "canceled"),
        status(8, "skip", "skipped"),
        status(9, "odd", "brand_new_state"),
        status(10, "real", "failed"),
      ]),
    );
    const runs = await reads.gitlabChecks(apiOver(transport)).atCommit(repo, SHA_A);
    assert.deepEqual(
      runs.map((r) => [r.name, r.status, r.conclusion]),
      [
        ["build", "completed", "success"],
        ["lint", "completed", "neutral"],
        ["deploy", "completed", "action_required"],
        ["test", "in_progress", undefined],
        ["queue", "queued", undefined],
        ["external/scan", "completed", "cancelled"],
        ["skip", "completed", "skipped"],
        ["odd", "completed", "unknown"],
        ["real", "completed", "failure"],
      ],
    );
    assert.deepEqual(runs[0], {
      name: "build",
      status: "completed",
      conclusion: "success",
      pipelineId: "88",
      url: "https://ci.example/5",
      completedAt: "2026-01-02T00:00:00Z",
      headSha: SHA_A,
    });
  });

  it("refuses anything that is not a full commit id", async () => {
    const checks = reads.gitlabChecks(apiOver(new StubTransport()));
    await assert.rejects(checks.atCommit(repo, "main"), kind("validation"));
    await assert.rejects(checks.atCommit(repo, "abc/../../x"), kind("validation"));
  });
});

describe("gitlab repository and identity reads", () => {
  it("reads the default branch and a branch head, null when the branch is missing", async () => {
    const transport = new StubTransport()
      .on("GET", PROJECT, ok({ id: 31, default_branch: "main" }))
      .on(
        "GET",
        `${PROJECT}/repository/branches/feature%2Fwidget`,
        ok({ name: "feature/widget", commit: { id: SHA_A } }),
      )
      .on("GET", `${PROJECT}/repository/branches/gone`, new HostError("not_found", "404", 404))
      .on("GET", `${PROJECT}/repository/branches/secret`, new HostError("transient", "502", 502));
    const meta = reads.gitlabRepoReads(apiOver(transport));
    assert.equal(await meta.defaultBranch(repo), "main");
    assert.equal(await meta.branchHead(repo, "feature/widget"), SHA_A);
    assert.equal(await meta.branchHead(repo, "gone"), null);
    await assert.rejects(meta.branchHead(repo, "secret"), kind("transient"));
  });

  it("builds URLs without credentials", () => {
    const meta = reads.gitlabRepoReads(apiOver(new StubTransport()));
    const base = `${INSTANCE}/octo-group/tools/widgets`;
    assert.equal(meta.cloneUrl(repo), `${base}.git`);
    assert.equal(meta.prHeadRefspec(pr), "refs/merge-requests/7/head");
    assert.equal(meta.webUrl(target), `${base}/-/merge_requests/7`);
    assert.equal(meta.webUrl({ kind: "issue", repo, number: 3 }), `${base}/-/issues/3`);
    assert.equal(meta.webUrl({ kind: "commit", repo, sha: SHA_A }), `${base}/-/commit/${SHA_A}`);
    assert.equal(meta.webUrl({ kind: "repo", repo }), base);
    assert.throws(() => meta.cloneUrl({ forgeId: "gl", slug: "x" }), kind("validation"));
  });

  it("knows itself from configuration and from whoami", async () => {
    const transport = new StubTransport().on(
      "GET",
      "/api/v4/user",
      ok(user("Hail-Bot", { bot: true })),
    );
    const gitToken = (): Promise<string> => Promise.resolve("invented-token-value");
    const identity = reads.gitlabIdentity(apiOver(transport), { gitToken });
    assert.equal(identity.isSelf("hail-bot"), false);
    assert.deepEqual(await identity.whoami(), { login: "Hail-Bot", id: "1", isBot: true });
    assert.equal(identity.isSelf("hail-bot"), true);
    assert.equal(identity.isSelf("alice"), false);
    assert.equal(identity.isBotAccount({ login: "group_4_bot_ab12" }), true);
    assert.equal(identity.isBotAccount({ login: "alice" }), false);
    assert.deepEqual(await identity.gitCredentials(repo), {
      username: "oauth2",
      password: "invented-token-value",
    });
    const configured = reads.gitlabIdentity(apiOver(transport), {
      botUsername: "hail-bot",
      gitToken,
    });
    assert.equal(configured.isSelf("HAIL-BOT"), true);
  });
});

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { GitHubApi } from "../../../src/forge/github/api.js";
import { createPullRequestReads, mapMergeability } from "../../../src/forge/github/pulls.js";
import { HostError, isHostError } from "../../../src/forge/types.js";
import { BASE, HEAD, MERGE, R, pr, pullJson, repo, user } from "./restFixtures.js";
import { API, StubTransport, data } from "./stubTransport.js";

function setup(): { transport: StubTransport; prs: ReturnType<typeof createPullRequestReads> } {
  const transport = new StubTransport();
  const prs = createPullRequestReads(new GitHubApi({ transport, apiUrl: API }));
  return { transport, prs };
}

describe("GitHub pull requests: get", () => {
  it("maps an open pull request", async () => {
    const { transport, prs } = setup();
    transport.on("GET", `${R}/pulls/7`, { json: pullJson() });
    assert.deepEqual(await prs.get(pr), {
      ref: pr,
      hostId: "PR_node7",
      state: "open",
      draft: false,
      title: "Add a widget",
      body: "",
      author: { login: "alice", isBot: false },
      headBranch: "feature/widget",
      headSha: HEAD,
      headIsFork: false,
      baseBranch: "main",
      labels: ["bot", "docs"],
      requestedReviewers: [{ login: "bob", isBot: false }],
      updatedAt: "2026-01-02T00:00:00Z",
      url: "https://forge.example/octo-org/widgets/pull/7",
      autoMerge: false,
      maintainerCanModify: false,
    });
  });

  it("names the repository of a pull request by its immutable id", async () => {
    const { transport, prs } = setup();
    const base = { ref: "main", sha: BASE, repo: { id: 4711, full_name: "octo-org/widgets" } };
    transport.on("GET", `${R}/pulls/7`, { json: pullJson({ base }) });
    assert.deepEqual((await prs.get(pr)).ref, { ...pr, repo: { ...repo, id: "4711" } });
  });

  it("does not report the test merge of an open pull request as a merge commit", async () => {
    const { transport, prs } = setup();
    transport.on("GET", `${R}/pulls/7`, { json: pullJson({ merge_commit_sha: MERGE }) });
    assert.equal("mergeCommit" in (await prs.get(pr)), false);
  });

  it("maps a merged pull request, a fork, auto-merge and a deleted author", async () => {
    const { transport, prs } = setup();
    transport.on("GET", `${R}/pulls/7`, {
      json: pullJson({
        state: "closed",
        merged_at: "2026-01-03T00:00:00Z",
        user: null,
        requested_reviewers: [{ login: "bob", type: "User", id: 102 }],
        head: { ref: "patch-1", sha: HEAD, repo: { full_name: "mallory/widgets" } },
        auto_merge: { merge_method: "squash", enabled_by: user("hail-bot[bot]", "Bot") },
        maintainer_can_modify: true,
      }),
    });
    const pull = await prs.get(pr);
    assert.equal(pull.state, "merged");
    assert.equal(pull.mergedAt, "2026-01-03T00:00:00Z");
    assert.equal("mergeCommit" in pull, false, "GitHub does not say it in this answer");
    assert.equal(pull.headIsFork, true);
    assert.deepEqual(pull.author, { login: "ghost" });
    assert.equal(pull.autoMerge, true);
    assert.equal(pull.autoMergeMethod, "squash");
    // The stable account id travels with the login.
    assert.deepEqual(pull.requestedReviewers, [{ login: "bob", id: "102", isBot: false }]);
    assert.equal(pull.maintainerCanModify, true);
  });

  it("treats a deleted head repository as a fork and a closed one as closed", async () => {
    const { transport, prs } = setup();
    transport.on("GET", `${R}/pulls/7`, {
      json: pullJson({ state: "closed", head: { ref: "gone", sha: HEAD, repo: null } }),
    });
    const pull = await prs.get(pr);
    assert.equal(pull.headIsFork, true);
    assert.equal(pull.state, "closed");
  });

  it("tells a fork by the id of the repository, because a name can pass to another one", async () => {
    const side = (id: number) => ({ id, full_name: "octo-org/widgets" });
    for (const [head, fork] of [
      [42, false],
      [43, true],
    ] as const) {
      const { transport, prs } = setup();
      transport.on("GET", `${R}/pulls/7`, {
        json: pullJson({
          head: { ref: "feature/widget", sha: HEAD, repo: side(head) },
          base: { ref: "main", repo: side(42) },
        }),
      });
      assert.equal((await prs.get(pr)).headIsFork, fork);
    }
  });

  it("rejects a response without a full head commit", async () => {
    const { transport, prs } = setup();
    transport.on("GET", `${R}/pulls/7`, {
      json: pullJson({ head: { ref: "x", sha: "abc", repo: null } }),
    });
    await assert.rejects(prs.get(pr), (err) => isHostError(err, "validation"));
  });

  it("lets a not-found from the transport through", async () => {
    const { transport, prs } = setup();
    transport.on("GET", `${R}/pulls/7`, new HostError("not_found", "no such pull request", 404));
    await assert.rejects(prs.get(pr), (err) => isHostError(err, "not_found"));
  });
});

describe("GitHub pull request closing issues", () => {
  it("reads every closing issue page and refuses a repeated cursor", async () => {
    const { transport, prs } = setup();
    transport.onGraphql("closingIssuesReferences(first: 100", (variables) => {
      const first = variables["after"] === null;
      return data({
        repository: {
          pullRequest: {
            closingIssuesReferences: {
              nodes: first
                ? [{ number: 7, repository: { nameWithOwner: "octo-org/widgets" } }]
                : [{ number: 9, repository: { nameWithOwner: "octo-org/gadgets" } }],
              pageInfo: first
                ? { hasNextPage: true, endCursor: "cursor-1" }
                : { hasNextPage: false, endCursor: null },
            },
          },
        },
      });
    });
    const closes = prs.closes;
    if (closes === undefined) throw new Error("GitHub pull reads lack closing issue support");
    assert.deepEqual(await closes(pr), [
      { repo: "octo-org/widgets", number: 7 },
      { repo: "octo-org/gadgets", number: 9 },
    ]);
    assert.equal(transport.requests.length, 2);
  });

  it("throws truncated when a later page repeats its cursor", async () => {
    const { transport, prs } = setup();
    transport.onGraphql("closingIssuesReferences(first: 100", () =>
      data({
        repository: {
          pullRequest: {
            closingIssuesReferences: {
              nodes: [],
              pageInfo: { hasNextPage: true, endCursor: "same" },
            },
          },
        },
      }),
    );
    const closes = prs.closes;
    if (closes === undefined) throw new Error("GitHub pull reads lack closing issue support");
    await assert.rejects(closes(pr), (error: unknown) => isHostError(error, "truncated"));
  });

  it("gives up on a list that does not end", async () => {
    const { transport, prs } = setup();
    let page = 0;
    transport.onGraphql("closingIssuesReferences(first: 100", () => {
      page += 1;
      const pageInfo = { hasNextPage: true, endCursor: `cursor-${String(page)}` };
      const closingIssuesReferences = { nodes: [], pageInfo };
      return data({ repository: { pullRequest: { closingIssuesReferences } } });
    });
    await assert.rejects(
      async () => prs.closes?.(pr),
      (error: unknown) => isHostError(error, "truncated"),
    );
    assert.equal(transport.requests.length, 10);
  });
});

describe("GitHub pull requests: list", () => {
  it("asks for open pull requests by default and filters by label", async () => {
    const { transport, prs } = setup();
    transport.on("GET", /\/pulls\?/u, {
      json: [pullJson(), pullJson({ number: 8, labels: [] })],
    });
    const list = await prs.list(repo, {
      label: "bot",
      headBranch: "feature/widget",
      baseBranch: "main",
    });
    assert.deepEqual(
      list.map((pull) => pull.ref.number),
      [7],
    );
    const sent = new URL(`${API}${transport.calls[0]?.slice(4) ?? ""}`).searchParams;
    assert.equal(sent.get("state"), "open");
    assert.equal(sent.get("head"), "octo-org:feature/widget");
    assert.equal(sent.get("base"), "main");
    assert.equal(sent.get("per_page"), "100");
  });

  it("lists merged pull requests as the merged subset of closed ones", async () => {
    const { transport, prs } = setup();
    transport.on("GET", /\/pulls\?/u, {
      json: [
        pullJson({ number: 1, state: "closed", merged_at: "2026-01-03T00:00:00Z" }),
        pullJson({ number: 2, state: "closed" }),
      ],
    });
    const list = await prs.list(repo, { state: "merged" });
    assert.deepEqual(
      list.map((pull) => pull.ref.number),
      [1],
    );
    assert.match(transport.calls[0] ?? "", /state=closed/u);
  });

  it("applies updatedSince to every row and stops only after a page with nothing recent", async () => {
    const { transport, prs } = setup();
    const page = (next: number, ...rows: unknown[]) => ({
      json: rows,
      headers: { link: `<${API}${R}/pulls?page=${String(next)}>; rel="next"` },
    });
    const row = (number: number, day: number) =>
      pullJson({ number, updated_at: `2026-01-0${String(day)}T00:00:00Z` });
    // Out of order: 4 is newer than 2, which is listed before it, and so is 5 on the next page.
    transport.on("GET", /\/pulls\?page=2/u, page(3, row(1, 1), row(5, 4)));
    transport.on("GET", /\/pulls\?page=3/u, page(4, row(6, 2), row(7, 1)));
    transport.on("GET", /\/pulls\?state/u, page(2, row(3, 5), row(2, 1), row(4, 5)));
    const list = await prs.list(repo, { updatedSince: "2026-01-04T00:00:00Z" });
    assert.deepEqual(
      list.map((pull) => pull.ref.number),
      [3, 4, 5],
    );
    assert.equal(transport.requests.length, 3);
    assert.match(transport.calls[0] ?? "", /sort=updated&direction=desc/u);
  });
});

describe("GitHub pull requests: the one that brought in a commit", () => {
  const named = async (...rows: unknown[]): Promise<number | null> => {
    const { transport, prs } = setup();
    transport.on("GET", new RegExp(`${R}/commits/${MERGE}/pulls`, "u"), { json: rows });
    return (await prs.mergedWith?.(repo, MERGE, "main")) ?? null;
  };
  const merged = (number: number, base: string | null = null): unknown =>
    pullJson({
      ...{ number, state: "closed", merged_at: "2026-01-03T00:00:00Z" },
      ...(base === null
        ? {}
        : { base: { ref: base, sha: BASE, repo: { full_name: "octo-org/widgets" } } }),
    });

  it("is the one merged into that branch, and nobody when that is not certain", async () => {
    assert.equal(await named(merged(12), pullJson({ number: 13 }), merged(14, "release")), 12);
    assert.equal(await named(), null);
    assert.equal(await named(pullJson({ number: 13 })), null);
    assert.equal(await named(merged(12), merged(15)), null);
  });

  it("asks for a full commit id only", async () => {
    const { transport, prs } = setup();
    for (const commit of ["main/../x", MERGE.slice(0, 12), `${MERGE}0`]) {
      await assert.rejects(async () => prs.mergedWith?.(repo, commit, "main"), HostError);
    }
    assert.deepEqual(transport.calls, []);
  });
});

describe("GitHub pull requests: whether a branch has the merge", () => {
  it("asks about the commit of the merge, seen from the branch", async () => {
    for (const [status, has] of [
      ["identical", true],
      ["ahead", true],
      ["behind", false],
      ["diverged", false],
    ] as const) {
      const { transport, prs } = setup();
      transport.on("GET", `${R}/pulls/${String(pr.number)}`, {
        json: { merged: true, merge_commit_sha: MERGE },
      });
      transport.on("GET", `${R}/compare/${MERGE}...release/2?per_page=1&page=2`, {
        json: { status },
      });
      assert.equal(await prs.mergedInto?.(pr, "release/2"), has, status);
    }
  });

  it("says no while there is no merge, or no such commit any more, and takes no shortened one", async () => {
    const ask = async (json: object) => {
      const { transport, prs } = setup();
      transport.on("GET", `${R}/pulls/${String(pr.number)}`, { json });
      transport.on("GET", `${R}/compare/${MERGE}...main?per_page=1&page=2`, {
        ...{ status: 404, json: { message: "Not Found" } },
      });
      return prs.mergedInto?.(pr, "main");
    };
    // Before the merge the commit is one of a test.
    assert.equal(await ask({ merged: false, merge_commit_sha: MERGE }), false);
    assert.equal(await ask({ merged: true, merge_commit_sha: null }), false);
    assert.equal(await ask({ merged: true, merge_commit_sha: MERGE }), false);
    await assert.rejects(ask({ merged: true, merge_commit_sha: MERGE.slice(0, 12) }), HostError);
  });
});

describe("GitHub pull requests: mergeability", () => {
  const node = (
    mergeable: string,
    status: string,
    extra: Record<string, unknown> = {},
  ): unknown => ({
    headRefOid: HEAD,
    isDraft: false,
    mergeable,
    mergeStateStatus: status,
    isInMergeQueue: false,
    autoMergeRequest: null,
    ...extra,
  });

  it("maps each state GitHub reports", () => {
    const cases: [string, string, string, string, string[]][] = [
      ["MERGEABLE", "CLEAN", "none", "clean", []],
      ["MERGEABLE", "HAS_HOOKS", "none", "clean", []],
      ["MERGEABLE", "UNSTABLE", "none", "unstable", ["checks-unstable"]],
      ["MERGEABLE", "BLOCKED", "none", "blocked", ["protection"]],
      ["MERGEABLE", "BEHIND", "none", "blocked", ["behind-base"]],
      ["CONFLICTING", "DIRTY", "conflicting", "blocked", ["conflicts"]],
      ["UNKNOWN", "UNKNOWN", "unknown", "unknown", ["unknown"]],
      ["UNKNOWN", "BLOCKED", "unknown", "unknown", ["protection", "unknown"]],
      ["MERGEABLE", "SOMETHING_NEW", "none", "unknown", ["unknown"]],
    ];
    for (const [mergeable, status, conflicts, verdict, reasons] of cases) {
      const result = mapMergeability(node(mergeable, status));
      assert.equal(result.conflicts, conflicts, status);
      assert.equal(result.hostVerdict, verdict, status);
      assert.deepEqual(result.blockedReasons, reasons, status);
    }
  });

  it("reports behind-base only when GitHub says so", () => {
    assert.equal(mapMergeability(node("MERGEABLE", "BEHIND")).behindBase, true);
    assert.equal("behindBase" in mapMergeability(node("MERGEABLE", "CLEAN")), false);
    assert.equal("behindBase" in mapMergeability(node("MERGEABLE", "BLOCKED")), false);
  });

  it("reads draft, queue membership, auto-merge and the head it was computed for", async () => {
    const { transport, prs } = setup();
    transport.onGraphql("mergeStateStatus", (variables) => {
      assert.deepEqual(variables, { owner: "octo-org", name: "widgets", number: 7 });
      return data({
        repository: {
          pullRequest: node("MERGEABLE", "BLOCKED", {
            isDraft: true,
            isInMergeQueue: true,
            autoMergeRequest: { enabledAt: "2026-01-02T00:00:00Z" },
          }),
        },
      });
    });
    const result = await prs.mergeability(pr);
    assert.equal(result.headSha, HEAD);
    assert.equal(result.draft, true);
    assert.equal(result.inMergeQueue, true);
    assert.equal(result.autoMerge, true);
    assert.deepEqual(result.blockedReasons, ["draft", "protection"]);
    assert.equal(transport.writes.length, 0);
  });

  it("answers not-found for a missing pull request instead of defaults", async () => {
    const { transport, prs } = setup();
    transport.onGraphql("mergeStateStatus", () => data({ repository: { pullRequest: null } }));
    await assert.rejects(prs.mergeability(pr), (err) => isHostError(err, "not_found"));
  });
});

describe("GitHub pull requests: size, files and diff", () => {
  it("reads the size", async () => {
    const { transport, prs } = setup();
    transport.on("GET", `${R}/pulls/7`, { json: pullJson() });
    assert.deepEqual(await prs.size(pr), { changedFiles: 2, additions: 10, deletions: 3 });
  });

  it("maps changed files", async () => {
    const { transport, prs } = setup();
    transport.on("GET", /\/pulls\/7\/files/u, {
      json: [
        { filename: "src/widget.ts", status: "added", patch: "@@ -0,0 +1 @@\r\n+x" },
        { filename: "docs/new.md", status: "renamed", previous_filename: "docs/old.md" },
        { filename: "bin/blob", status: "changed" },
      ],
    });
    assert.deepEqual(await prs.files(pr), [
      { path: "src/widget.ts", status: "added", patch: "@@ -0,0 +1 @@\r\n+x" },
      { path: "docs/new.md", status: "renamed", previousPath: "docs/old.md" },
      { path: "bin/blob", status: "other" },
    ]);
  });

  it("throws truncated when the file list hits GitHub's cap", async () => {
    const { transport, prs } = setup();
    const files = Array.from({ length: 3000 }, (_, i) => ({
      filename: `f${String(i)}`,
      status: "added",
    }));
    transport
      .on("GET", /\/pulls\/7\/files/u, { json: files })
      .on("GET", `${R}/pulls/7`, { json: pullJson({ changed_files: 3200 }) });
    await assert.rejects(prs.files(pr), (err) => isHostError(err, "truncated"));
  });

  it("asks for the diff media type and maps a refusal to truncated", async () => {
    const ok = setup();
    ok.transport.on("GET", `${R}/pulls/7`, { text: "diff --git a/x b/x\n" });
    assert.equal(await ok.prs.diff(pr), "diff --git a/x b/x\n");
    assert.equal(ok.transport.requests[0]?.headers?.["accept"], "application/vnd.github.diff");

    const tooLarge = setup();
    tooLarge.transport.on(
      "GET",
      `${R}/pulls/7`,
      new HostError("validation", "not acceptable", 406),
    );
    await assert.rejects(tooLarge.prs.diff(pr), (err) => isHostError(err, "truncated"));
  });

  it("keeps the base commit out of the head", async () => {
    const { transport, prs } = setup();
    transport.on("GET", `${R}/pulls/7`, { json: pullJson() });
    assert.notEqual((await prs.get(pr)).headSha, BASE);
  });
});

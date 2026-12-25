/** Invented REST and GraphQL bodies in the shape GitHub documents. Every value is fictional. */

export const HEAD = "a".repeat(40);
export const BASE = "b".repeat(40);
export const MERGE = "c".repeat(40);

export const repo = { forgeId: "github", slug: "octo-org/widgets" };
export const pr = { repo, number: 7 };
export const R = "/repos/octo-org/widgets";

export const user = (login: string, type = "User"): unknown => ({ login, type });

export function pullJson(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    number: 7,
    node_id: "PR_node7",
    state: "open",
    draft: false,
    title: "Add a widget",
    body: null,
    user: user("alice"),
    head: { ref: "feature/widget", sha: HEAD, repo: { full_name: "octo-org/widgets" } },
    base: { ref: "main", sha: BASE, repo: { full_name: "Octo-Org/Widgets" } },
    labels: [{ name: "bot" }, { name: "docs" }],
    requested_reviewers: [user("bob")],
    updated_at: "2026-01-02T00:00:00Z",
    merged_at: null,
    merge_commit_sha: MERGE,
    html_url: "https://forge.example/octo-org/widgets/pull/7",
    auto_merge: null,
    maintainer_can_modify: false,
    mergeable: true,
    mergeable_state: "clean",
    changed_files: 2,
    additions: 10,
    deletions: 3,
    ...overrides,
  };
}

export function commentNode(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    fullDatabaseId: "9001",
    databaseId: 9001,
    body: "bot:review",
    createdAt: "2026-01-02T00:00:00Z",
    updatedAt: "2026-01-02T00:00:00Z",
    lastEditedAt: null,
    isMinimized: false,
    author: { __typename: "User", login: "alice" },
    editor: null,
    ...overrides,
  };
}

export function page(nodes: unknown[], cursor: string | null = null): unknown {
  return { nodes, pageInfo: { hasNextPage: cursor !== null, endCursor: cursor } };
}

export function checkRunJson(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 1,
    name: "ci",
    head_sha: HEAD,
    status: "completed",
    conclusion: "success",
    started_at: "2026-01-02T00:00:00Z",
    completed_at: "2026-01-02T00:05:00Z",
    html_url: "https://forge.example/octo-org/widgets/runs/1",
    details_url: null,
    app: { id: 11, slug: "widget-ci" },
    check_suite: { id: 500 },
    ...overrides,
  };
}

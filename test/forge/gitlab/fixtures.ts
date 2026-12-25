/** Invented GitLab-shaped fixtures, following the field names in GitLab's API documentation. */

export const SHA_A = "a".repeat(40);
export const SHA_B = "b".repeat(40);

export const repo = { forgeId: "gl", slug: "octo-group/tools/widgets" };
export const pr = { repo, number: 7 };
export const PROJECT = "/api/v4/projects/octo-group%2Ftools%2Fwidgets";
export const MR = `${PROJECT}/merge_requests/7`;

/** Invented numeric user ids, one per username, so tests can tell accounts apart by id. */
export const USER_IDS: Readonly<Record<string, number>> = { alice: 11, bob: 12, carol: 13 };

export function user(username: string, extra: Record<string, unknown> = {}): object {
  return { id: USER_IDS[username] ?? 1, username, name: username, state: "active", ...extra };
}

export function mergeRequest(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 9001,
    iid: 7,
    project_id: 31,
    title: "Add a widget",
    description: "Adds the widget.",
    state: "opened",
    draft: false,
    author: user("alice"),
    source_branch: "feature/widget",
    target_branch: "main",
    source_project_id: 31,
    target_project_id: 31,
    labels: ["bot"],
    reviewers: [user("project_31_bot_0a1b2c3d4e5f")],
    assignees: [],
    sha: SHA_A,
    merge_commit_sha: null,
    merged_at: null,
    updated_at: "2026-01-02T03:04:05.000Z",
    web_url: "https://gitlab.example/octo-group/tools/widgets/-/merge_requests/7",
    has_conflicts: false,
    detailed_merge_status: "mergeable",
    changes_count: "2",
    ...extra,
  };
}

export function note(id: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    type: null,
    body: `note ${String(id)}`,
    author: user("bob"),
    created_at: "2026-01-02T00:00:00.000Z",
    updated_at: "2026-01-02T00:00:00.000Z",
    system: false,
    resolvable: false,
    ...extra,
  };
}

export function discussion(id: string, notes: object[], individual = false): object {
  return { id, individual_note: individual, notes };
}

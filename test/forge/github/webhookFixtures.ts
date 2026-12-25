/**
 * Invented webhook bodies in the shape GitHub documents. Every value is
 * fictional; only the field names follow the published payload schemas.
 */

export const HEAD = "a".repeat(40);
export const OTHER = "b".repeat(40);
export const ZERO = "0".repeat(40);

const repository = { full_name: "octo-org/widgets" };

export function pullRequestBody(action: string, extra: Record<string, unknown> = {}): unknown {
  return {
    action,
    number: 7,
    pull_request: {
      number: 7,
      draft: false,
      merged: false,
      user: { login: "alice", id: 101 },
      head: { ref: "feature/widget", sha: HEAD },
      base: { ref: "main" },
    },
    repository,
    sender: { login: "bob", id: 102 },
    ...extra,
  };
}

export function issueCommentBody(action: string, extra: Record<string, unknown> = {}): unknown {
  return {
    action,
    issue: { number: 7, pull_request: { url: "https://api.forge.example/pulls/7" } },
    comment: { id: 9001, user: { login: "alice", id: 101 }, body: "bot:review\r\nplease" },
    repository,
    sender: { login: "alice", id: 101 },
    ...extra,
  };
}

export function reviewBody(
  action: string,
  state: string,
  review: Record<string, unknown> = {},
): unknown {
  return {
    action,
    review: {
      id: 4242,
      state,
      user: { login: "bob", id: 102 },
      body: null,
      commit_id: OTHER,
      ...review,
    },
    pull_request: { number: 7, head: { ref: "feature/widget", sha: HEAD }, base: { ref: "main" } },
    repository,
    sender: { login: "bob", id: 102 },
  };
}

export function pushBody(ref: string, after: string): unknown {
  return {
    ref,
    before: OTHER,
    after,
    created: false,
    deleted: after === ZERO,
    forced: false,
    pusher: { name: "alice" },
    repository,
    sender: { login: "alice", id: 101 },
  };
}

export function checkSuiteBody(action: string): unknown {
  return {
    action,
    check_suite: {
      id: 55,
      head_sha: HEAD,
      head_branch: "feature/widget",
      status: "completed",
      conclusion: "success",
      app: { slug: "widget-ci" },
      pull_requests: [],
    },
    repository,
    sender: { login: "alice", id: 101 },
  };
}

export function workflowRunBody(action: string): unknown {
  return {
    action,
    workflow_run: {
      id: 77,
      name: "ci",
      path: ".github/workflows/ci.yml",
      event: "pull_request",
      status: "completed",
      conclusion: "failure",
      head_sha: HEAD,
      head_branch: "feature/widget",
    },
    repository,
    sender: { login: "alice", id: 101 },
  };
}

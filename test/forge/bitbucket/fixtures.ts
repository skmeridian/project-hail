/** Invented fixtures shaped per the Bitbucket Cloud REST and webhook documentation. Nothing here is real. */

export const REPO = { forgeId: "bb", slug: "octo-org/widgets" } as const;
export const PR = { repo: REPO, number: 7 } as const;
export const BASE = "/repositories/octo-org/widgets";

export const HEAD = "a1b2c3d4e5f6".padEnd(40, "0");
export const HEAD_SHORT = HEAD.slice(0, 12);
export const MERGE = "f0e1d2c3b4a5".padEnd(40, "9");

export const ALICE = "{11111111-1111-4111-8111-111111111111}";
export const BOB = "{22222222-2222-4222-8222-222222222222}";
export const BOT = "{99999999-9999-4999-8999-999999999999}";

export function account(uuid: string, type = "user"): Record<string, unknown> {
  return { type, uuid, display_name: "Someone", nickname: "someone" };
}

export function repository(fullName: string = REPO.slug): Record<string, unknown> {
  return { type: "repository", full_name: fullName, name: "widgets", uuid: "{repo-uuid}" };
}

export function pullRequest(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "pullrequest",
    id: 7,
    title: "Add a widget",
    description: "Adds the widget.",
    state: "OPEN",
    draft: false,
    author: account(ALICE),
    source: {
      branch: { name: "feature/widget" },
      commit: { hash: HEAD_SHORT },
      repository: repository(),
    },
    destination: {
      branch: { name: "main", merge_strategies: ["merge_commit", "squash"] },
      commit: { hash: "c0ffee000000" },
      repository: repository(),
    },
    reviewers: [account(BOT, "app_user")],
    participants: [],
    close_source_branch: false,
    created_on: "2026-01-01T00:00:00.000000+00:00",
    updated_on: "2026-01-02T00:00:00.000000+00:00",
    links: { html: { href: "https://bitbucket.org/octo-org/widgets/pull-requests/7" } },
    ...over,
  };
}

export function comment(id: number, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "pullrequest_comment",
    id,
    content: { raw: `comment ${String(id)}`, markup: "markdown", html: "" },
    user: account(ALICE),
    deleted: false,
    pending: false,
    created_on: `2026-01-0${String((id % 9) + 1)}T00:00:00.000000+00:00`,
    updated_on: `2026-01-0${String((id % 9) + 1)}T00:00:00.000000+00:00`,
    ...over,
  };
}

export function page(values: unknown[], next?: string): Record<string, unknown> {
  return { pagelen: 50, values, ...(next === undefined ? {} : { next }) };
}

export function commit(hash: string = HEAD): Record<string, unknown> {
  return { type: "commit", hash };
}

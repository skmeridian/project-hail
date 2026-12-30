import { execFileSync } from "node:child_process";

import { pullJson } from "../../forge/github/restFixtures.js";
import type { Origin } from "../../workspace/support/harness.js";
import type { FakeGitHubWorld } from "./fakeGitHub.js";

const SLUG = "octo-org/widgets";
const BRANCH = "feature/widget";
const PULL = `/repos/${SLUG}/pulls/7`;
const ISSUE = `/repos/${SLUG}/issues/7`;
const PAGE = { hasNextPage: false, endCursor: null };
const ALICE = { login: "alice", id: 101, type: "User" };
/**
 * One pull request on a code host. Git is the only record of commits, so the
 * API and a clone never disagree. It knows no write: one that reaches the
 * server is refused there and is on its list.
 */
export class WidgetHost implements FakeGitHubWorld {
  readonly gitDir: string;
  readonly base: string;
  /** What an external reviewer that answers with a check reported at every commit; null: nothing yet. */
  secondOpinion: "success" | "failure" | null = null;

  /** When the pull request last changed. A comment moves it, as on the real code host. */
  updatedAt = "2026-01-02T00:00:00Z";

  /** What the author wrote as the pull request's description. */
  description = "Adds a widget.";

  /** Whether the pull request was closed without a merge. */
  closed = false;

  /**
   * Comments the GraphQL list returns, oldest first. Empty until a test or a
   * host that accepts writes adds one, so a read-only host answers as before.
   */
  readonly comments: Record<string, unknown>[] = [];

  /** Set when the pull request was merged. Null leaves `merged_at` as the fixture's null. */
  mergedAt: string | null = null;

  private constructor(origin: Origin, base: string) {
    this.gitDir = origin.url;
    this.base = base;
    this.git("update-ref", "refs/pull/7/head", this.head);
  }

  /** A pull request with one commit, on a branch of its own. The fake agents call widget 2 closed. */
  static async open(origin: Origin, widget = 1): Promise<WidgetHost> {
    const base = await origin.branch(BRANCH, "main");
    await origin.commit(
      BRANCH,
      { "src/widget.ts": `const widget = ${String(widget)};\n` },
      "add a widget",
    );
    return new WidgetHost(origin, base);
  }

  get head(): string {
    return this.git("rev-parse", `refs/heads/${BRANCH}`);
  }

  private git(...args: string[]): string {
    return execFileSync("git", ["--git-dir", this.gitDir, ...args], { encoding: "utf8" }).trim();
  }

  private numstat(): { filename: string; additions: number; deletions: number }[] {
    const text = this.git("diff", "--numstat", `${this.base}...${this.head}`);
    return text.split("\n").map((line) => {
      const [added = "0", removed = "0", filename = ""] = line.split("\t");
      return { filename, additions: Number(added), deletions: Number(removed) };
    });
  }

  private pull(): unknown {
    const repo = { full_name: SLUG, id: 11 };
    const files = this.numstat();
    const sum = (key: "additions" | "deletions") => files.reduce((all, file) => all + file[key], 0);
    return pullJson({
      updated_at: this.updatedAt,
      ...{ user: ALICE, body: this.description, labels: [{ name: "bot" }] },
      head: { ref: BRANCH, sha: this.head, repo },
      base: { ref: "main", sha: this.base, repo },
      ...{ changed_files: files.length, additions: sum("additions"), deletions: sum("deletions") },
      merge_commit_sha: null,
      ...(this.closed ? { state: "closed", closed_at: "2026-01-02T01:00:00Z" } : {}),
      ...(this.mergedAt === null ? {} : { merged_at: this.mergedAt, state: "closed" }),
    });
  }

  /** Points the pull-request ref at the branch, so a later fetch sees a push. */
  alignPullRef(): void {
    this.git("update-ref", "refs/pull/7/head", this.head);
  }

  private checkRuns(sha: string): unknown {
    const run = (id: number, name: string, app: number, conclusion: string) => ({
      ...{ id, name, head_sha: sha, status: "completed", conclusion },
      ...{ started_at: "2026-01-02T00:00:00Z", completed_at: "2026-01-02T00:01:00Z" },
      ...{ app: { id: app, slug: `example-${name}`, name }, check_suite: { id: id + 100 } },
    });
    const runs = [run(1, "build", 4242, "success")];
    if (this.secondOpinion !== null) runs.push(run(2, "second-opinion", 4343, this.secondOpinion));
    return { total_count: runs.length, check_runs: runs };
  }

  rest(path: string, accept: string): unknown {
    const commit = /\/commits\/([0-9a-f]{40})\/(check-runs|statuses)$/u.exec(path);
    if (commit !== null) {
      const [, sha = "", what] = commit;
      return what === "statuses" ? [] : this.checkRuns(sha);
    }
    const range = `${this.base}...${this.head}`;
    switch (path) {
      case `/repos/${SLUG}`:
        return { id: 11, full_name: SLUG, default_branch: "main" };
      case "/user/101":
        return ALICE;
      case `/repos/${SLUG}/collaborators/alice/permission`:
        return { permission: "admin", role_name: "admin", user: ALICE };
      case `/repos/${SLUG}/git/ref/heads/main`:
        return { ref: "refs/heads/main", object: { sha: this.git("rev-parse", "main") } };
      case `/repos/${SLUG}/git/ref/heads/${BRANCH}`:
        return { ref: `refs/heads/${BRANCH}`, object: { sha: this.head } };
      // Nothing is required by a rule of the code host.
      case `/repos/${SLUG}/branches/main`:
        return { name: "main", protected: false };
      case `/repos/${SLUG}/rules/branches/main`:
        return [];
      case `/repos/${SLUG}/pulls`:
        return this.mergedAt === null ? [this.pull()] : [];
      case PULL:
        return accept.includes("diff") ? `${this.git("diff", range)}\n` : this.pull();
      case `${PULL}/files`:
        return this.numstat().map((file) => ({
          ...file,
          ...{ status: "added", changes: file.additions + file.deletions },
          patch: this.git("diff", range, "--", file.filename).replace(/^[^]*?(?=^@@)/mu, ""),
        }));
      case `${PULL}/commits`:
        // Alice pushed them all: none is by an agent of Hail's.
        return this.git("rev-list", "--reverse", `${this.base}..${this.head}`)
          .split("\n")
          .map((sha) => ({
            ...{ sha, author: ALICE, committer: ALICE, parents: [{ sha: this.base }] },
            commit: { message: "add a widget", verification: { verified: true } },
          }));
      case `${PULL}/reviews`:
        return [];
      case `${ISSUE}/labels`:
        return [{ name: "bot" }];
      case `/repos/${SLUG}/actions/runs`:
        return { total_count: 0, workflow_runs: [] };
      default:
        return undefined;
    }
  }

  graphql(query: string): unknown {
    if (/^\s*mutation\b/u.test(query)) return undefined;
    const alice = { __typename: "User", login: ALICE.login, databaseId: ALICE.id };
    const labelled = {
      createdAt: "2026-01-02T00:00:00Z",
      ...{ actor: alice, label: { name: "bot" } },
    };
    return {
      repository: {
        pullRequest: {
          ...{ id: "PR_node7", headRefOid: this.head, isDraft: false, isInMergeQueue: false },
          ...{ mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", reviewDecision: null },
          ...{ body: this.description, author: alice, editor: null, lastEditedAt: null },
          userContentEdits: { totalCount: 0, nodes: [] },
          latestOpinionatedReviews: { pageInfo: PAGE, nodes: [] },
          reviewThreads: { pageInfo: PAGE, nodes: [] },
        },
        issueOrPullRequest: {
          ...{ __typename: "PullRequest", author: alice, editor: null, lastEditedAt: null },
          comments: {
            pageInfo: PAGE,
            nodes: this.comments,
          },
          labels: { pageInfo: PAGE, nodes: [{ name: "bot" }] },
          timelineItems: {
            pageInfo: PAGE,
            nodes: query.includes("LABELED_EVENT") ? [labelled] : [],
          },
        },
      },
    };
  }
}

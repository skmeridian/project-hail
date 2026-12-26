import { HostError, isHostError } from "../types.js";
import type { Checks, Comments, Identity, PrRef, PullRequests } from "../types.js";
import type { RepoMeta, RepoRef, ReviewThreads, Reviews, Target } from "../types.js";
import { isFullCommitId } from "../../util/commitId.js";
import type { GitLabApi } from "./api.js";
import { approvalSummaryOf, reviewsOf } from "./approvals.js";
import { actorOf, changedFileOf, checkRunsOf, commentOf, commentsOfDiscussions } from "./map.js";
import { isTokenBotUsername, mergeabilityOf, pullRequestOf, threadsOfDiscussions } from "./map.js";
import { asObject, int, optStr, str } from "./wire.js";

/** The read half of `PullRequests`. */
export type PullRequestReads = Pick<
  PullRequests,
  "get" | "list" | "mergeability" | "size" | "files" | "diff"
>;
/** The read half of `Comments`. */
export type CommentReads = Pick<Comments, "list" | "get">;
/** The read half of `Reviews`. */
export type ReviewReads = Pick<Reviews, "list" | "approvals">;
/** The read half of `ReviewThreads`. */
export type ThreadReads = Pick<ReviewThreads, "list">;
/** The read half of `RepoMeta`. */
export type RepoReads = Omit<RepoMeta, "deleteBranch"> & Required<Pick<RepoMeta, "stableId">>;

const LIST_STATE = { open: "opened", closed: "closed", merged: "merged", all: "all" } as const;

/** `/projects/:id/merge_requests/:iid` plus `rest`. */
export function mergeRequestPath(api: GitLabApi, pr: PrRef, rest = ""): string {
  if (!Number.isSafeInteger(pr.number) || pr.number <= 0) {
    throw new HostError("validation", "not a merge request number");
  }
  return api.project(pr.repo, `/merge_requests/${String(pr.number)}${rest}`);
}

function notesPath(api: GitLabApi, target: Target, rest = ""): string {
  return target.kind === "pr"
    ? mergeRequestPath(api, target, `/notes${rest}`)
    : api.project(target.repo, `/issues/${String(target.number)}/notes${rest}`);
}

/**
 * Merge request reads. Every method re-reads from GitLab and throws rather
 * than guess; `files` and `size` throw `truncated` when GitLab reports more
 * files than it returned, so a partial change list is never reviewed as whole.
 */
export function gitlabPullRequestReads(api: GitLabApi): PullRequestReads {
  const read = (pr: PrRef, query?: Record<string, boolean>): Promise<unknown> =>
    api.json({ path: mergeRequestPath(api, pr), repo: pr.repo, ...(query ? { query } : {}) });
  const fileCount = async (pr: PrRef): Promise<number> => {
    const count = optStr(asObject(await read(pr), "merge request"), "changes_count") ?? "0";
    if (!/^\d+$/u.test(count)) {
      throw new HostError("truncated", `GitLab reports ${count} changed files; the list is capped`);
    }
    return Number(count);
  };
  return {
    get: async (pr) => pullRequestOf(await read(pr), pr.repo),
    list: async (repo, filter = {}) => {
      const items = await api.all({
        path: api.project(repo, "/merge_requests"),
        repo,
        query: {
          state: LIST_STATE[filter.state ?? "open"],
          source_branch: filter.headBranch,
          target_branch: filter.baseBranch,
          labels: filter.label,
          updated_after: filter.updatedSince,
          order_by: "updated_at",
          // Newest first: a row updated while the list is paged moves to the front, so rows are
          // repeated, not skipped. Oldest first, it would leave a gap.
          sort: "desc",
        },
      });
      return items.map((item) => pullRequestOf(item, repo));
    },
    mergeability: async (pr) =>
      mergeabilityOf(await read(pr, { include_diverged_commits_count: true })),
    size: async (pr) => ({ changedFiles: await fileCount(pr), additions: null, deletions: null }),
    files: async (pr) => {
      const expected = await fileCount(pr);
      const diffs = await api.all({ path: mergeRequestPath(api, pr, "/diffs"), repo: pr.repo });
      if (diffs.length < expected) {
        throw new HostError("truncated", "GitLab returned fewer diffs than the merge request has");
      }
      return diffs.map(changedFileOf);
    },
    diff: (pr) => api.text({ path: mergeRequestPath(api, pr, "/raw_diffs"), repo: pr.repo }),
  };
}

/**
 * Comment reads. Merge request comments come from the discussions list so
 * that notes inside resolvable threads are not counted as conversation;
 * system notes are never returned. `get` returns null only for a 404.
 */
export function gitlabCommentReads(api: GitLabApi): CommentReads {
  return {
    list: async (target, options = {}) => {
      const comments =
        target.kind === "pr"
          ? commentsOfDiscussions(
              await api.all({
                path: mergeRequestPath(api, target, "/discussions"),
                repo: target.repo,
              }),
            )
          : (
              await api.all({
                path: notesPath(api, target),
                repo: target.repo,
                query: { sort: "asc", order_by: "created_at" },
              })
            )
              .filter((note) => asObject(note, "note")["system"] !== true)
              .map(commentOf);
      const since = options.since === undefined ? null : Date.parse(options.since);
      if (since === null) return comments;
      if (Number.isNaN(since)) throw new HostError("validation", "`since` is not a time");
      return comments.filter((c) => Date.parse(c.updatedAt ?? c.createdAt) >= since);
    },
    get: async (repo, commentId, target) => {
      if (target === undefined) {
        throw new HostError("unsupported", "GitLab reads a note only through its merge request");
      }
      if (!/^\d+$/u.test(commentId)) throw new HostError("validation", "not a note id");
      try {
        const note = await api.json({ path: notesPath(api, target, `/${commentId}`), repo });
        return asObject(note, "note")["system"] === true ? null : commentOf(note);
      } catch (err) {
        if (isHostError(err, "not_found")) return null;
        throw err;
      }
    },
  };
}

/** Review and approval reads; see `approvalSummaryOf` for what is and is not known. */
export function gitlabReviewReads(api: GitLabApi): ReviewReads {
  const both = async (pr: PrRef): Promise<[unknown, readonly unknown[]]> => [
    await api.json({ path: mergeRequestPath(api, pr, "/approvals"), repo: pr.repo }),
    await api.all({ path: mergeRequestPath(api, pr, "/reviewers"), repo: pr.repo }),
  ];
  return {
    list: async (pr) => reviewsOf(...(await both(pr))),
    approvals: async (pr) => approvalSummaryOf(...(await both(pr))),
  };
}

/** Review thread reads: every resolvable discussion, or `truncated`. */
export function gitlabThreadReads(api: GitLabApi): ThreadReads {
  return {
    list: async (pr) =>
      threadsOfDiscussions(
        await api.all({ path: mergeRequestPath(api, pr, "/discussions"), repo: pr.repo }),
      ),
  };
}

/** Check reads: CI jobs and external statuses at a commit, newest per name. */
export function gitlabChecks(api: GitLabApi): Checks {
  return {
    atCommit: async (repo, sha) => {
      if (!isFullCommitId(sha)) throw new HostError("validation", "not a commit id");
      return checkRunsOf(
        await api.all({ path: api.project(repo, `/repository/commits/${sha}/statuses`), repo }),
      );
    },
  };
}

/** Repository reads and URL building. URLs never carry a credential. */
export function gitlabRepoReads(api: GitLabApi): RepoReads {
  const web = (repo: RepoRef, rest = ""): string => {
    api.project(repo);
    return `${api.instance}/${repo.slug}${rest}`;
  };
  const project = async (repo: RepoRef) =>
    asObject(await api.json({ path: api.project(repo), repo }), "project");
  return {
    stableId: async (repo) => String(int(await project(repo), "id", "project")),
    defaultBranch: async (repo) => str(await project(repo), "default_branch", "project"),
    branchHead: async (repo, branch) => {
      const path = api.project(repo, `/repository/branches/${encodeURIComponent(branch)}`);
      try {
        const answer = asObject(await api.json({ path, repo }), "branch");
        return str(asObject(answer["commit"], "branch commit"), "id", "branch commit");
      } catch (err) {
        if (isHostError(err, "not_found")) return null;
        throw err;
      }
    },
    cloneUrl: (repo) => web(repo, ".git"),
    prHeadRefspec: (pr) => `refs/merge-requests/${String(pr.number)}/head`,
    webUrl: (target) => {
      if (target.kind === "repo") return web(target.repo);
      if (target.kind === "commit") return web(target.repo, `/-/commit/${target.sha}`);
      const segment = target.kind === "pr" ? "merge_requests" : "issues";
      return web(target.repo, `/-/${segment}/${String(target.number)}`);
    },
  };
}

/**
 * Who the bot is. `isSelf` knows the configured username and the one learned
 * from `whoami`; before either is known it answers false. Git credentials are
 * the access token as the password with the user name `oauth2`, handed to the
 * host only.
 */
export function gitlabIdentity(
  api: GitLabApi,
  deps: {
    readonly botUsername?: string;
    readonly gitToken: (as: "bot" | "operator", repo: RepoRef) => Promise<string>;
  },
): Identity {
  let learned: string | undefined;
  return {
    whoami: async (as = "bot") => {
      const actor = actorOf(await api.json({ path: "/user", identity: as }), "user");
      if (as === "bot") learned = actor.login;
      return actor;
    },
    isSelf: (login) => {
      const lower = login.toLowerCase();
      return lower === deps.botUsername?.toLowerCase() || lower === learned?.toLowerCase();
    },
    isBotAccount: (actor) => actor.isBot === true || isTokenBotUsername(actor.login),
    gitCredentials: async (repo, as = "bot") => ({
      username: "oauth2",
      password: await deps.gitToken(as, repo),
    }),
    // One token kind: the same token, marked for pushing. The write guard withholds it outside live.
    pushCredentials: async (repo, as = "bot") => ({
      username: "oauth2",
      password: await deps.gitToken(as, repo),
      use: "push",
    }),
    rateBudget: () => Promise.resolve(api.budgets()),
  };
}

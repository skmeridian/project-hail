import { HostError, isHostError } from "../types.js";
import type { Comments, Labels, PrRef, PullRequests, RepoMeta } from "../types.js";
import type { ReviewThreads, Reviews, Target } from "../types.js";
import { isFullCommitId } from "../../util/commitId.js";
import type { GitLabApi } from "./api.js";
import { stillAt } from "../branchTip.js";
import { titleForDraft } from "./draft.js";
import { commentOf, pullRequestOf } from "./map.js";
import { mergeRequestPath } from "./reads.js";
import { asObject, int, list, optBool, optStr, str } from "./wire.js";
import { readAccepted } from "../accepted.js";

/** The write half of `PullRequests`. */
export type PullRequestWrites = Pick<PullRequests, "create" | "update" | "setDraft" | "merge">;
/** The write half of `Reviews`. */
export type ReviewWrites = Pick<Reviews, "approve" | "requestReview">;
/** The write half of `ReviewThreads`. */
export type ThreadWrites = Required<Pick<ReviewThreads, "reply" | "setResolved">>;

/**
 * Runs a write and renames the failure by HTTP status. GitLab reuses statuses
 * per endpoint (409 is "the head moved" on a merge and "already exists"
 * elsewhere), so each call site states what a status means there. Rate limits
 * and transient failures always pass through unchanged.
 */
export async function remap<T>(
  run: () => Promise<T>,
  byStatus: Readonly<Record<number, readonly [HostError["kind"], string]>>,
): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (isHostError(err) && err.status !== undefined && err.retryClass === "fatal") {
      const mapped = byStatus[err.status];
      if (mapped !== undefined) {
        throw new HostError(mapped[0], mapped[1], err.status, { cause: err });
      }
    }
    throw err;
  }
}

function targetPath(api: GitLabApi, target: Target, rest = ""): string {
  if (target.kind === "pr") return mergeRequestPath(api, target, rest);
  if (!Number.isSafeInteger(target.number) || target.number <= 0) {
    throw new HostError("validation", "not an issue number");
  }
  return api.project(target.repo, `/issues/${String(target.number)}${rest}`);
}

/**
 * Merge request writes.
 *
 * `merge` always sends the expected head as `sha`, and GitLab refuses with
 * 409 when the source branch has moved; that refusal is `head_moved`. A
 * `rebase` merge is `unsupported`: on GitLab it rewrites the source branch,
 * which Hail never does. `setDraft` reads the title first and writes only
 * when the state differs.
 */
export function gitlabPullRequestWrites(api: GitLabApi): PullRequestWrites {
  return {
    create: async (repo, input) =>
      pullRequestOf(
        await api.json({
          method: "POST",
          path: api.project(repo, "/merge_requests"),
          repo,
          body: {
            source_branch: input.head,
            target_branch: input.base,
            title: input.draft === true ? titleForDraft(input.title, true) : input.title,
            description: input.body,
          },
        }),
        repo,
      ),
    update: async (pr, patch) => {
      const body = {
        ...(patch.title === undefined ? {} : { title: patch.title }),
        ...(patch.body === undefined ? {} : { description: patch.body }),
        ...(patch.baseBranch === undefined ? {} : { target_branch: patch.baseBranch }),
      };
      if (Object.keys(body).length === 0) return;
      await api.json({ method: "PUT", path: mergeRequestPath(api, pr), repo: pr.repo, body });
    },
    setDraft: async (pr, draft) => {
      const path = mergeRequestPath(api, pr);
      const current = asObject(await api.json({ path, repo: pr.repo }), "merge request");
      const title = str(current, "title", "merge request");
      const wanted = titleForDraft(title, draft);
      if (wanted === title) return;
      await api.json({ method: "PUT", path, repo: pr.repo, body: { title: wanted } });
    },
    merge: async (pr, options) => {
      if (options.method === "rebase") {
        throw new HostError("unsupported", "a rebase merge rewrites the source branch on GitLab");
      }
      if (!isFullCommitId(options.expectedHead)) {
        throw new HostError("validation", "the expected head is not a commit id");
      }
      const answer = await remap(
        () =>
          api.json({
            method: "PUT",
            path: mergeRequestPath(api, pr, "/merge"),
            repo: pr.repo,
            body: {
              sha: options.expectedHead,
              squash: options.method === "squash",
              ...(options.deleteBranch === undefined
                ? {}
                : { should_remove_source_branch: options.deleteBranch }),
            },
          }),
        {
          401: ["forbidden", "the token may not merge this merge request"],
          405: ["not_mergeable", "GitLab says the merge request cannot be merged"],
          409: ["head_moved", "the source branch head is not the expected commit"],
          422: ["not_mergeable", "GitLab could not merge the branch"],
        },
      );
      const mergeCommit = await readAccepted(() =>
        optStr(asObject(answer, "merge request"), "merge_commit_sha"),
      );
      return mergeCommit === undefined ? {} : { mergeCommit };
    },
  };
}

/** Posts a note on a merge request or an issue. The body has already passed the outbound guard. */
export function gitlabCommentWrites(api: GitLabApi): Pick<Comments, "post"> {
  return {
    post: async (target, body, options = {}) =>
      commentOf(
        await api.json({
          method: "POST",
          path: targetPath(api, target, "/notes"),
          repo: target.repo,
          body: { body },
          ...(options.as === undefined ? {} : { identity: options.as }),
        }),
      ),
  };
}

/**
 * Labels. `add` and `remove` use GitLab's `add_labels` and `remove_labels`,
 * which are idempotent and leave other labels alone. `ensure` looks the label
 * up first and treats "already exists" on create as success, so two workers
 * racing to create it both end well.
 */
export function gitlabLabels(api: GitLabApi): Labels {
  const edit = async (target: Target, field: string, labels: readonly string[]): Promise<void> => {
    if (labels.length === 0) return;
    if (labels.some((label) => label.includes(","))) {
      throw new HostError("validation", "a GitLab label name cannot contain a comma");
    }
    await api.json({
      method: "PUT",
      path: targetPath(api, target),
      repo: target.repo,
      body: { [field]: labels.join(",") },
    });
  };
  return {
    list: async (target) =>
      list(
        asObject(await api.json({ path: targetPath(api, target), repo: target.repo }), "target"),
        "labels",
      ).filter((label): label is string => typeof label === "string"),
    add: (target, labels) => edit(target, "add_labels", labels),
    remove: (target, labels) => edit(target, "remove_labels", labels),
    ensure: async (repo, label) => {
      const one = api.project(repo, `/labels/${encodeURIComponent(label.name)}`);
      try {
        await api.json({ path: one, repo });
        return "exists";
      } catch (err) {
        if (!isHostError(err, "not_found")) throw err;
      }
      const color = label.color.startsWith("#") ? label.color : `#${label.color}`;
      try {
        await api.json({
          method: "POST",
          path: api.project(repo, "/labels"),
          repo,
          body: {
            name: label.name,
            color,
            ...(label.description === undefined ? {} : { description: label.description }),
          },
        });
        return "created";
      } catch (err) {
        if (isHostError(err) && err.status === 409) return "exists";
        throw err;
      }
    },
  };
}

/**
 * Approval and reviewer requests.
 *
 * `approve` is check-then-act: it reads the approvals first and does nothing
 * when the bot has already approved. The approval always names the expected
 * head, and GitLab answers 409 when the head differs (`head_moved`).
 * `requestReview` adds to the current reviewers; it never replaces them.
 */
export function gitlabReviewWrites(api: GitLabApi, comments: Pick<Comments, "post">): ReviewWrites {
  return {
    approve: async (pr, body, options) => {
      const state = asObject(
        await api.json({ path: mergeRequestPath(api, pr, "/approvals"), repo: pr.repo }),
        "approvals",
      );
      if (optBool(state, "user_has_approved") !== true) {
        await remap(
          () =>
            api.json({
              method: "POST",
              path: mergeRequestPath(api, pr, "/approve"),
              repo: pr.repo,
              body: { sha: options.expectedHead },
            }),
          {
            401: ["forbidden", "the bot account may not approve this merge request"],
            409: ["head_moved", "the merge request head is not the expected commit"],
          },
        );
      }
      if (body.trim() !== "") await comments.post({ kind: "pr", ...pr }, body);
    },
    requestReview: async (pr, logins, options = {}) => {
      const identity = options.as === undefined ? {} : { identity: options.as };
      const path = mergeRequestPath(api, pr);
      const current = asObject(await api.json({ path, repo: pr.repo }), "merge request");
      const ids = new Set(
        list(current, "reviewers").map((user) => int(asObject(user, "reviewer"), "id", "reviewer")),
      );
      const before = ids.size;
      for (const login of logins) {
        const found = await api.all({ path: "/users", query: { username: login } });
        const match = found
          .map((user) => asObject(user, "user"))
          .find((user) => optStr(user, "username")?.toLowerCase() === login.toLowerCase());
        if (match === undefined) throw new HostError("not_found", "no such GitLab user");
        ids.add(int(match, "id", "user"));
      }
      if (ids.size === before) return;
      await api.json({
        method: "PUT",
        path,
        repo: pr.repo,
        body: { reviewer_ids: [...ids] },
        ...identity,
      });
    },
  };
}

function discussionPath(api: GitLabApi, pr: PrRef, threadId: string, rest = ""): string {
  if (!/^[0-9a-f]{1,64}$/u.test(threadId)) {
    throw new HostError("validation", "not a discussion id");
  }
  return mergeRequestPath(api, pr, `/discussions/${threadId}${rest}`);
}

/** Replies to and resolves resolvable discussions. Setting the state a thread already has is harmless. */
export function gitlabThreadWrites(api: GitLabApi): ThreadWrites {
  return {
    reply: async (pr, threadId, body) => {
      await api.json({
        method: "POST",
        path: discussionPath(api, pr, threadId, "/notes"),
        repo: pr.repo,
        body: { body },
      });
    },
    setResolved: async (pr, threadId, resolved) => {
      await api.json({
        method: "PUT",
        path: discussionPath(api, pr, threadId),
        repo: pr.repo,
        body: { resolved },
      });
    },
  };
}

/** Deletes a branch that is still at the expected commit. A branch that is already gone is success, so a repeated cleanup job is harmless. */
export function gitlabBranchDelete(
  api: GitLabApi,
  reads: Pick<RepoMeta, "branchHead">,
): Pick<RepoMeta, "deleteBranch"> {
  return {
    deleteBranch: async (repo, branch, expectedHead) => {
      if (!(await stillAt(() => reads.branchHead(repo, branch), expectedHead))) return;
      const path = api.project(repo, `/repository/branches/${encodeURIComponent(branch)}`);
      try {
        await api.json({ method: "DELETE", path, repo });
      } catch (err) {
        if (!isHostError(err, "not_found")) throw err;
      }
    },
  };
}

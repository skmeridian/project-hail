import { HostError, isHostError } from "../types.js";
import type { BranchSync, MergeMethod, MergeOptions, PrRef } from "../types.js";
import type { PullRequest, PullRequests, RepoRef, Sha } from "../types.js";
import { assertOwnRepo, repoPath, withQuery } from "./context.js";
import type { GiteaContext } from "./context.js";
import { DRAFT_PREFIXES, hasDraftPrefix, toPullRequest } from "./mappers.js";
import { fetchPull, pullPath } from "./readPulls.js";
import { sha } from "./wire.js";
import { unconfirmed } from "../accepted.js";

/** The write half of {@link PullRequests}. */
export type PullWrites = Pick<PullRequests, "create" | "update" | "setDraft" | "merge">;

/** The prefix this adapter writes to mark a draft. */
export const DRAFT_PREFIX = "WIP: ";

const MERGE_STYLES: Readonly<Record<MergeMethod, string>> = {
  merge: "merge",
  squash: "squash",
  rebase: "rebase",
};

/** The title with or without a work-in-progress prefix. Pure, so a repeated call changes nothing. */
export function draftTitle(title: string, draft: boolean): string {
  if (draft) return hasDraftPrefix(title) ? title : `${DRAFT_PREFIX}${title}`;
  let rest = title.trimStart();
  // More than one prefix can be stacked; all of them mark the draft.
  while (hasDraftPrefix(rest)) {
    const upper = rest.toUpperCase();
    const prefix = DRAFT_PREFIXES.find((candidate) => upper.startsWith(candidate)) ?? "";
    rest = rest.slice(prefix.length).trimStart();
  }
  return rest;
}

/**
 * The documented merge request body. The two products publish different
 * spellings for the merge style key, so each gets the one its reference
 * names. `head_commit_id` is sent to both: it asks the forge to merge only
 * that commit.
 */
export function mergeBody(context: GiteaContext, options: MergeOptions): Record<string, unknown> {
  return {
    [context.flavor === "forgejo" ? "Do" : "do"]: MERGE_STYLES[options.method],
    head_commit_id: options.expectedHead,
    ...(options.deleteBranch === undefined
      ? {}
      : { delete_branch_after_merge: options.deleteBranch }),
  };
}

/** Anything thrown that is not an `Error` is wrapped, so callers always classify a real error. */
function asError(thrown: unknown): Error {
  return thrown instanceof Error
    ? thrown
    : new HostError("transient", "the forge call failed without an error", undefined, {
        cause: thrown,
      });
}

async function readPull(context: GiteaContext, pr: PrRef): Promise<PullRequest> {
  return toPullRequest(await fetchPull(context, pr), pr.repo);
}

function mergedResult(pull: PullRequest): { mergeCommit?: Sha } {
  return pull.mergeCommit === undefined ? {} : { mergeCommit: pull.mergeCommit };
}

/**
 * Merges a pull request only at the commit the decision was made on.
 *
 * The reference offers `head_commit_id` but does not say how a mismatch is
 * answered, so the guard does not rest on it alone: the head is re-read
 * immediately before the call, the expected commit is sent with it, and the
 * pull request is re-read afterwards to confirm it merged at that commit.
 * A failed or cut-off call is settled by reading, never by sending the merge
 * again. A pull request that is already merged or closed is refused before
 * anything is sent, so a duplicated job cannot merge twice.
 */
async function merge(
  context: GiteaContext,
  pr: PrRef,
  options: MergeOptions,
): Promise<{ mergeCommit?: Sha }> {
  const expected = sha(options.expectedHead, "expectedHead");
  const before = await readPull(context, pr);
  if (before.headSha !== expected) {
    throw new HostError("head_moved", "the pull request head is not the expected commit");
  }
  if (before.state !== "open") {
    // Also when it is already merged: this call did not merge it, so it does not report a merge.
    throw new HostError("not_mergeable", `the pull request is already ${before.state}`);
  }

  let failure: Error | undefined;
  try {
    await context.transport.request({
      method: "POST",
      path: pullPath(pr, "/merge"),
      body: mergeBody(context, { ...options, expectedHead: expected }),
      repo: pr.repo,
    });
  } catch (err) {
    // "Not now" is not an outcome to settle; the job waits and runs again.
    if (isHostError(err, "rate_limited")) throw err;
    failure = asError(err);
  }

  let after: PullRequest;
  try {
    after = await readPull(context, pr);
  } catch (err) {
    throw failure ?? unconfirmed(err);
  }
  if (after.headSha !== expected) {
    throw new HostError(
      "head_moved",
      after.state === "merged"
        ? "the pull request merged at a commit other than the expected one"
        : "the pull request head moved during the merge",
    );
  }
  if (after.state === "merged") return mergedResult(after);
  if (failure === undefined) {
    throw new HostError("transient", "the forge accepted the merge but has not completed it");
  }
  // 405 and 409 are the documented refusals of a merge the forge will not do.
  if (failure instanceof HostError && (failure.status === 405 || failure.status === 409)) {
    throw new HostError("not_mergeable", failure.message, failure.status, { cause: failure });
  }
  throw failure;
}

/** Pull request writes. Each one re-reads what it depends on first, so a repeated call is harmless. */
export function createPullWrites(context: GiteaContext): PullWrites {
  return {
    async create(
      repo: RepoRef,
      input: { head: string; base: string; title: string; body: string; draft?: boolean },
    ): Promise<PullRequest> {
      assertOwnRepo(context, repo);
      const response = await context.transport.request({
        method: "POST",
        path: repoPath(repo, "/pulls"),
        body: {
          head: input.head,
          base: input.base,
          title: draftTitle(input.title, input.draft === true),
          body: input.body,
        },
        repo,
      });
      return toPullRequest(response.json, repo);
    },

    async update(
      pr: PrRef,
      patch: { title?: string; body?: string; baseBranch?: string },
    ): Promise<void> {
      assertOwnRepo(context, pr.repo);
      const body = {
        ...(patch.title === undefined ? {} : { title: patch.title }),
        ...(patch.body === undefined ? {} : { body: patch.body }),
        ...(patch.baseBranch === undefined ? {} : { base: patch.baseBranch }),
      };
      if (Object.keys(body).length === 0) return;
      await context.transport.request({ method: "PATCH", path: pullPath(pr), body, repo: pr.repo });
    },

    async setDraft(pr: PrRef, draft: boolean): Promise<void> {
      const current = await readPull(context, pr);
      if (current.draft === draft) return;
      const title = draftTitle(current.title, draft);
      if (title === current.title) {
        // Marked as a draft by a prefix the instance configured and this adapter does not know.
        throw new HostError("unsupported", "the draft marker of this pull request is not known");
      }
      await context.transport.request({
        method: "PATCH",
        path: pullPath(pr),
        body: { title },
        repo: pr.repo,
      });
    },

    merge: (pr: PrRef, options: MergeOptions) => merge(context, pr, options),
  };
}

/**
 * Server-side branch update by merge (never rebase). The endpoint takes no
 * expected head, so the head is re-read immediately before the call; the
 * update adds a merge commit on top of whatever the head is and discards
 * nothing, and any verdict is bound to a commit id in any case.
 */
export function createBranchSync(context: GiteaContext): BranchSync {
  return {
    async updateFromBase(pr: PrRef, expectedHead: Sha): Promise<void> {
      const expected = sha(expectedHead, "expectedHead");
      const current = await readPull(context, pr);
      if (current.headSha !== expected) {
        throw new HostError("head_moved", "the pull request head is not the expected commit");
      }
      await context.transport.request({
        method: "POST",
        path: withQuery(pullPath(pr, "/update"), { style: "merge" }),
        repo: pr.repo,
      });
    },
  };
}

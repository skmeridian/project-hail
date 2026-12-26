import { HostError, isHostError } from "../types.js";
import type { MergeMethod, MergeOptions, PrRef, Sha } from "../types.js";
import { isFullCommitId } from "../../util/commitId.js";
import { readAccepted } from "../accepted.js";
import type { BitbucketClient } from "./client.js";
import { commitId, prPath } from "./config.js";
import { asRecord, dig, digString, needString, toPrState } from "./wire.js";
import type { Wire } from "./wire.js";

/** Hail's merge methods in Bitbucket's vocabulary. `rebase` means "rebase and fast-forward": no merge commit. */
export const BITBUCKET_MERGE_STRATEGY: Readonly<Record<MergeMethod, string>> = Object.freeze({
  merge: "merge_commit",
  squash: "squash",
  rebase: "rebase_fast_forward",
});

function refuse(reason: string): HostError {
  return new HostError("not_mergeable", `bitbucket: ${reason}`);
}

/** The pull request's source commit as Bitbucket reports it (possibly abbreviated). */
function sourceHash(raw: Wire): string {
  return commitId(
    needString(dig(raw, "source", "commit", "hash"), "pullrequest.source.commit.hash"),
  );
}

/**
 * Confirms a pull request that reads as merged was merged at the expected
 * head, and returns its merge commit. The comparison is by prefix against the
 * hash Bitbucket reports, with no further request: after a merge the source
 * branch may be gone, and a failed lookup must not turn a completed merge into
 * an error that is retried for ever. For the same reason a merge commit whose
 * full id cannot be read is left out.
 */
async function confirmMerged(
  client: BitbucketClient,
  pr: PrRef,
  raw: Wire,
  expectedHead: Sha,
): Promise<{ mergeCommit?: Sha }> {
  if (!expectedHead.startsWith(sourceHash(raw))) {
    throw new HostError(
      "head_moved",
      "bitbucket: the pull request was merged at a commit other than the reviewed one",
    );
  }
  const hash = digString(raw, "merge_commit", "hash");
  if (hash === null) return {};
  const full = await client.fullSha(pr.repo.slug, hash, pr.repo.forgeId).catch(() => null);
  return full === null ? {} : { mergeCommit: full };
}

/**
 * Merges a pull request only at `expectedHead`.
 *
 * Bitbucket's merge call takes no expected commit, so the guard is emulated:
 * the pull request is re-read immediately before the call and the result is
 * verified after it. The whole function is safe to run again: a pull request
 * that is already merged at the expected head is reported as success without
 * a second merge, which is also how a timed-out or still-running merge is
 * picked up by the retry. An ambiguous answer is settled by reading, never by
 * sending the merge again blind.
 */
export async function mergePullRequest(
  client: BitbucketClient,
  pr: PrRef,
  options: MergeOptions,
): Promise<{ mergeCommit?: Sha }> {
  const path = prPath(client.options, pr);
  const expectedHead = commitId(options.expectedHead);
  if (!isFullCommitId(expectedHead)) {
    throw new HostError("validation", "bitbucket: expectedHead must be a full commit id");
  }

  const before = await client.getObject(path, pr.repo);
  const state = toPrState(before["state"]);
  if (state === "merged") return confirmMerged(client, pr, before, expectedHead);
  if (state !== "open") throw refuse("the pull request is closed");
  const head = await client.fullSha(
    digString(before, "source", "repository", "full_name") ?? pr.repo.slug,
    sourceHash(before),
    pr.repo.forgeId,
  );
  if (head !== expectedHead) {
    throw new HostError("head_moved", "bitbucket: the head is no longer the reviewed commit");
  }
  if (before["draft"] === true) throw refuse("the pull request is a draft");
  if (before["queued"] === true) throw refuse("the pull request is in a merge queue");
  const strategy = BITBUCKET_MERGE_STRATEGY[options.method];
  const allowed = dig(before, "destination", "branch", "merge_strategies");
  if (Array.isArray(allowed) && !allowed.includes(strategy)) {
    throw refuse(`the destination branch does not allow the ${strategy} strategy`);
  }

  let merged: Wire | null = null;
  try {
    const response = await client.send({
      method: "POST",
      path: `${path}/merge`,
      repo: pr.repo,
      body: {
        type: "pullrequest",
        merge_strategy: strategy,
        // Always explicit: left out, Bitbucket falls back to what was chosen when the pull request was opened.
        close_source_branch: options.deleteBranch === true,
      },
    });
    if (response.status === 200) merged = asRecord(response.json);
  } catch (err) {
    if (isHostError(err) && err.status === 409) {
      // "One of the refs involved changed": find out which before deciding what it means.
      const now = await client.getObject(path, pr.repo);
      if (!expectedHead.startsWith(sourceHash(now))) {
        throw new HostError("head_moved", "bitbucket: the head moved during the merge", 409, {
          cause: err,
        });
      }
      throw new HostError("transient", "bitbucket: a ref changed during the merge", 409, {
        cause: err,
      });
    }
    if (isHostError(err) && err.status === 400) {
      throw new HostError("not_mergeable", err.message, 400, { cause: err });
    }
    throw err;
  }

  // A 202, or a 200 whose body is not the merged pull request: read the outcome.
  const { after, state: now } = await readAccepted(async () => {
    const read = merged?.["state"] === "MERGED" ? merged : await client.getObject(path, pr.repo);
    sourceHash(read);
    return { after: read, state: toPrState(read["state"]) };
  });
  if (now === "merged") return confirmMerged(client, pr, after, expectedHead);
  if (after["queued"] === true) {
    throw refuse("Bitbucket placed the pull request in a merge queue, which Hail does not drive");
  }
  throw new HostError("transient", "bitbucket: the merge was accepted and has not finished");
}

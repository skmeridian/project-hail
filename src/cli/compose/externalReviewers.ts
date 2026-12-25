import { reviewStagesOf } from "../../config/reviewStages.js";
import { accountOf } from "../../config/types.js";
import type { HailConfig, RepoConfig, ReviewerConfig } from "../../config/types.js";
import type { ExternalReviewSetup } from "../../pipeline/handlers/stageKit.js";
import { buildReviewer } from "../../reviewers/parse.js";
import type { ReviewerSpec } from "../../reviewers/parse.js";
import { chainProblems, createReviewerRegistry } from "../../reviewers/registry.js";
import { ReviewerSpecError } from "../../reviewers/shared.js";
import type { ReviewerChain, ReviewerPolicy } from "../../reviewers/types.js";
import { parseDuration } from "../../util/duration.js";
import { externalWaitMs } from "./loop.js";
import { ComposeError } from "./runtime.js";

const MINUTE_MS = 60_000;

/**
 * The commit a written approval names: the first word of 7 to 40 hexadecimal
 * digits. The approval counts only when that word is the head (or a prefix of
 * it), so a number that is no commit makes it "another commit", never a pass.
 */
const NAMED_COMMIT = "\\b([0-9a-f]{7,40})\\b";

/** Host-written: the reviewer's own words never reach a notice. */
const DECLINED = "the reviewer answered that it did not review";

/**
 * The reviewer definition behind a `reviewers.<id>` entry. Pure.
 *
 * Invariants:
 * - An approval is bound to a commit: by the commit the code host recorded on
 *   a review, by the commit the text names, or, only with
 *   `allow_time_bound_approval`, by time.
 * - A `comment-pattern` reviewer without `approve_pattern` never approves.
 * - Accounts are compared by stable id. The configuration does not say whether
 *   an account is a bot, so its kind is left open and not compared.
 */
export function toReviewerSpec(id: string, reviewer: ReviewerConfig): ReviewerSpec {
  const policy: ReviewerPolicy = {
    maxSummonsPerHead: reviewer.max_summons_per_head,
    silenceMinutes:
      reviewer.silence === undefined ? 0 : parseDuration(reviewer.silence) / MINUTE_MS,
    summonIdentity: reviewer.summon_identity,
    autoReviewsOnPush: reviewer.auto_reviews_on_push,
    allowTimeBoundApproval: reviewer.allow_time_bound_approval,
  };
  switch (reviewer.type) {
    case "comment-pattern":
      return {
        kind: "comment-summoned",
        id,
        actors: reviewer.accounts.map(accountOf),
        summon: {
          ...(reviewer.summon_comment === undefined ? {} : { comment: reviewer.summon_comment }),
          marker: reviewer.summon_marker,
        },
        ...(reviewer.approve_pattern === undefined
          ? {}
          : {
              approved: {
                in: ["comment", "review"],
                match: reviewer.approve_pattern,
                commit: NAMED_COMMIT,
                commitFromReview: true,
              },
            }),
        changes: {
          unresolvedThreads: true,
          changesRequestedReviews: true,
          ...(reviewer.changes_pattern === undefined ? {} : { match: reviewer.changes_pattern }),
        },
        declined:
          reviewer.decline_pattern === undefined
            ? []
            : [{ match: reviewer.decline_pattern, reason: DECLINED, retryable: true }],
        // Without a comment to post there is nothing to ask with: the service reviews by itself.
        policy: {
          ...policy,
          autoReviewsOnPush: policy.autoReviewsOnPush || reviewer.summon_comment === undefined,
        },
      };
    case "native-review":
      return { kind: "native-review", id, users: reviewer.accounts.map(accountOf), policy };
    case "status-check":
      return {
        kind: "status-check",
        id,
        check: reviewer.check,
        source: reviewer.source,
        // A check cannot be asked; it reports by itself or not at all.
        policy: { ...policy, autoReviewsOnPush: true },
      };
  }
}

/** The chain of a repository, with every reviewer it names. */
function setupOf(config: HailConfig, repo: RepoConfig): ExternalReviewSetup {
  const { reviewers: ids, mode, quorum } = repo.external_review;
  const chain: ReviewerChain =
    // Without a number every reviewer is needed: the strictest reading.
    mode === "quorum"
      ? { mode, quorum: quorum ?? ids.length, reviewers: ids }
      : { mode, reviewers: ids };
  const built = [...new Set(ids)].map((id) => {
    const reviewer = config.reviewers[id];
    if (reviewer === undefined) throw new ReviewerSpecError(id, "is not defined");
    return buildReviewer(toReviewerSpec(id, reviewer));
  });
  const reviewers = createReviewerRegistry(built);
  const problems = chainProblems(chain, reviewers);
  if (problems.length > 0) throw new ReviewerSpecError("(chain)", problems.join("; "));
  return { chain, reviewers, waitMs: externalWaitMs(config, repo) };
}

/**
 * Builds the external reviewers of every repository whose external stage
 * runs, once, when the process starts.
 *
 * Invariant: a definition that cannot work stops the start; it is never
 * found out by a pull request that waits. The answer for a repository is
 * null only when its stage is off or names no reviewer.
 *
 * @throws {ComposeError} naming the repository, the reviewer and the setting, never a value.
 */
export function composeExternalReviewers(
  config: HailConfig,
): (repo: RepoConfig) => ExternalReviewSetup | null {
  const setups = new Map<string, ExternalReviewSetup>();
  for (const repo of Object.values(config.repos)) {
    if (repo.mode === "off" || reviewStagesOf(repo).external === "off") continue;
    if (repo.external_review.reviewers.length === 0) continue;
    try {
      setups.set(repo.slug, setupOf(config, repo));
    } catch (error) {
      if (!(error instanceof ReviewerSpecError)) throw error;
      throw new ComposeError(`external review of ${repo.slug}: ${error.message}`);
    }
  }
  return (repo) => setups.get(repo.slug) ?? null;
}

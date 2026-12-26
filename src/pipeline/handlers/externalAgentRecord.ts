/**
 * What Hail keeps about a review it had a local agent do on behalf of an
 * external reviewer: one row on the effect ledger per request, and the job
 * that produces it.
 */
import type { EffectRecord, JsonObject, NewJob } from "../../core/types.js";
import { prRefFromThreadKey } from "../../forge/types.js";
import type { AgentReviewRecord, FindingRef, ReviewedAuthor } from "../../reviewers/types.js";
import type { Finding } from "../types.js";
import { recordFact, standingRow } from "./effect.js";
import type { EffectKey } from "./effect.js";
import { grantedPolicy, retriesGranted } from "./externalChain.js";
import { storedFindings, storedSummary, verdictDetail } from "./reviewPrompt.js";
import type { StageDeps, StageTarget } from "./stageKit.js";

/** Effect kind of the result of one requested review: key `<reviewer>:<head>:<attempt>`. */
export const AGENT_REVIEW_EFFECT = "external-agent-review";

/** Effect kind of the comment with such a result, under the same key. */
export const AGENT_REVIEW_POST_EFFECT = "external-agent-review-post";

/** One request to a local agent for a review of one head. */
export interface AgentReviewKey {
  readonly reviewerId: string;
  readonly attempt: number;
}

/** What came of a request. `declined` and `unavailable` mean no review happened; their reasons are host-written. */
export type AgentReviewOutcome =
  | { readonly kind: "approved" }
  | { readonly kind: "changes" }
  | { readonly kind: "declined"; readonly reason: string; readonly retryable: boolean }
  | { readonly kind: "unavailable"; readonly reason: string };

/** A stored result with everything needed to post it again after a crash. */
export interface StoredAgentReview {
  readonly outcome: AgentReviewOutcome;
  /** How often a person had asked for a `retry` when a declined request was stored. */
  readonly retries?: number;
  readonly at: string;
  /** The agent that reviewed; empty when none ran. */
  readonly runner: string;
  readonly author: ReviewedAuthor;
  /** Whose turn in the rotation it used, when the agent stood in for another. */
  readonly turnOf?: string;
  readonly summary: string;
  /** Blocking and minor findings. Untrusted text. */
  readonly findings: readonly Finding[];
}

/**
 * The job that runs one requested review.
 *
 * Invariant: one queued job per reviewer and thread; a newer request replaces
 * a queued older one. The payload names the head and the attempt it is for.
 */
export function externalAgentJob(
  threadKey: string,
  headSha: string,
  { reviewerId, attempt }: AgentReviewKey,
): NewJob {
  return {
    kind: "run.external-agent",
    threadKey,
    dedupeKey: `${threadKey}:run.external-agent:${reviewerId}`,
    payload: { headSha, reviewer: reviewerId, attempt },
  };
}

function keyOf(threadKey: string, head: string, request: AgentReviewKey): EffectKey {
  const key = `${request.reviewerId}:${head}:${String(request.attempt)}`;
  return { threadKey, kind: AGENT_REVIEW_EFFECT, key, head };
}

/**
 * Stores the result of a request. The first stored result stands, and one
 * stored in shadow mode is flagged and counts only while in shadow mode.
 */
export async function recordAgentReview(
  deps: StageDeps,
  target: Pick<StageTarget, "host" | "repo">,
  threadKey: string,
  head: string,
  request: AgentReviewKey,
  review: StoredAgentReview,
): Promise<void> {
  const { outcome, at, runner, author } = review;
  const detail: JsonObject = {
    ...verdictDetail(review.summary, review.findings, false),
    ...{ at, runner, author: { ...author }, result: outcome.kind },
    ...(review.turnOf === undefined ? {} : { turnOf: review.turnOf }),
    ...("reason" in outcome ? { reason: outcome.reason } : {}),
    ...(outcome.kind === "declined"
      ? {
          retryable: outcome.retryable,
          retries: await retriesGranted(deps.effects, threadKey, head),
        }
      : {}),
  };
  await recordFact(deps, target, keyOf(threadKey, head, request), detail);
}

function authorIn(value: unknown): ReviewedAuthor {
  if (typeof value !== "object" || value === null) return { kind: "unknown" };
  const { kind, runner } = value as Record<string, unknown>;
  if (kind === "not-hail") return { kind };
  return kind === "runner" && typeof runner === "string" ? { kind, runner } : { kind: "unknown" };
}

/** Reads a stored row. Anything malformed is "no review happened", never a pass. */
function parseRow(row: EffectRecord | null): StoredAgentReview | null {
  if (row?.state !== "confirmed" || row.detail === null) return null;
  const { detail } = row;
  const { at, runner, author, result, reason } = detail;
  const why = typeof reason === "string" ? reason : "the stored result cannot be read";
  const findings = storedFindings({ detail });
  let outcome: AgentReviewOutcome = { kind: "declined", reason: why, retryable: false };
  if (result === "approved") outcome = { kind: "approved" };
  else if (result === "changes" && findings.some(blocks)) outcome = { kind: "changes" };
  else if (result === "unavailable") outcome = { kind: "unavailable", reason: why };
  else if (result === "declined" && detail["retryable"] === true) {
    outcome = { kind: "declined", reason: why, retryable: true };
  }
  return {
    outcome,
    ...(typeof detail["retries"] === "number" ? { retries: detail["retries"] } : {}),
    at: typeof at === "string" ? at : row.updatedAt.toISOString(),
    runner: typeof runner === "string" ? runner : "",
    author: authorIn(author),
    ...(typeof detail["turnOf"] === "string" ? { turnOf: detail["turnOf"] } : {}),
    summary: storedSummary({ detail }),
    findings,
  };
}

const blocks = (finding: Finding): boolean => finding.severity !== "MINOR";

/** The stored result of one request in the repository's current mode, or null when there is none. */
export async function readAgentReview(
  deps: StageDeps,
  target: Pick<StageTarget, "host" | "repo">,
  threadKey: string,
  head: string,
  request: AgentReviewKey,
): Promise<StoredAgentReview | null> {
  return parseRow(await standingRow(deps, target, keyOf(threadKey, head, request)));
}

/** A finding as the chain hands it on. The id names the reviewer, because two agents may both say "F1". */
function findingRef(reviewerId: string, finding: Finding): FindingRef {
  return {
    source: "review",
    id: `${reviewerId}:${finding.id}`,
    body: `${finding.title}\n\n${finding.body}`,
    ...(finding.file === undefined ? {} : { path: finding.file }),
    ...(finding.line === undefined ? {} : { line: finding.line }),
  };
}

/** A decline that asking again cannot help is asked about once more after a person's `retry`. Pure. */
function askedSince({ outcome, retries }: StoredAgentReview, granted: number): AgentReviewOutcome {
  return outcome.kind === "declined" && retries !== undefined && retries < granted
    ? { ...outcome, retryable: true }
    : outcome;
}

/**
 * Builds `StageDeps.agentReviews`: the recorded results of a repository's
 * agent reviewers at one head.
 *
 * Invariant: only the results of requests that could have been made are read,
 * in the repository's current mode, so a result from shadow mode never counts
 * once the repository is live. Minor findings are left out: they do not block.
 */
export function agentReviewReader(deps: () => StageDeps): NonNullable<StageDeps["agentReviews"]> {
  return async (threadKey, head) => {
    const kit = deps();
    const pr = prRefFromThreadKey(threadKey, kit.forges.defaultForgeId);
    const setup = pr === null ? null : kit.externalReview(pr.repo);
    if (pr === null || setup?.agents === undefined) return [];
    const target = { host: kit.forges.get(pr.repo.forgeId), repo: pr.repo };
    const retries = await retriesGranted(kit.effects, threadKey, head);
    const records: AgentReviewRecord[] = [];
    for (const reviewerId of setup.agents.keys()) {
      const reviewer = setup.reviewers.get(reviewerId);
      const most = reviewer === undefined ? 0 : grantedPolicy(reviewer, retries).maxSummonsPerHead;
      for (let attempt = 1; attempt <= most; attempt += 1) {
        const review = await readAgentReview(kit, target, threadKey, head, { reviewerId, attempt });
        if (review === null) continue;
        const { at, runner, author, findings } = review;
        const outcome = askedSince(review, retries);
        records.push({
          ...{ reviewerId, head, at, runner, author },
          id: `${reviewerId}:${String(attempt)}`,
          ...(review.turnOf === undefined ? {} : { turnOf: review.turnOf }),
          result:
            outcome.kind === "changes"
              ? {
                  kind: "changes",
                  findings: findings.filter(blocks).map((one) => findingRef(reviewerId, one)),
                }
              : outcome,
        });
      }
    }
    return records;
  };
}

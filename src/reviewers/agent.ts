import { assertSummonContext } from "./summonContext.js";
import type { PrRef, Sha } from "../forge/types.js";
import { assertPolicy, isAfter, timeOf, windowElapsed } from "./shared.js";
import type {
  ExternalReviewer,
  IndependencePolicy,
  IndependenceRecord,
  ReviewedAuthor,
  ReviewerPolicy,
} from "./types.js";

/**
 * A second local agent acting as a reviewer. The host runs it and records its
 * result (the `run.external-agent` handler in `src/pipeline/handlers`); this
 * module only judges the record.
 */
export interface AgentReviewerSpec {
  readonly kind: "agent";
  readonly id: string;
  /**
   * `different-runner` (the default when configuration says nothing): the
   * review must be run by a runner other than the one that wrote the change.
   * `allow`: the same runner may review its own change. Stated explicitly
   * here so that the weaker choice is always a written decision.
   */
  readonly independence: IndependencePolicy;
  readonly policy: ReviewerPolicy;
}

/** What the reviewer asks the host to do when summoned. */
export interface AgentReviewRequest {
  readonly reviewerId: string;
  readonly pr: PrRef;
  readonly head: Sha;
  readonly attempt: number;
  /** The rule the host must honour when it picks the runner; when it cannot, it records `unavailable`. */
  readonly independence: IndependencePolicy;
}

/**
 * The host side of an agent reviewer: starts (normally: enqueues) a read-only
 * review run for the request. Must be idempotent per `(reviewerId, head,
 * attempt)`. The run's validated result is stored as an `AgentReviewRecord`
 * and reaches the reviewer through `PrActivity.agentReviews`.
 */
export interface AgentReviewLauncher {
  launch(request: AgentReviewRequest): Promise<void>;
}

/** Why a request to a local agent gave no review, in the host's words. The only reasons that are passed on. */
export const AGENT_REASONS = {
  unusable: "the agent's run gave no usable review",
  paused: "every agent for this review is at a usage limit or paused",
  budget: "a budget would be exceeded, so the review was not run",
  none: "no agent that may do this review is configured",
  readsOutside:
    "the agent may be able to read files outside its checkout, and it may not run here for that reason",
  barred:
    "no agent is left that may do this review: the others wrote the change under review or reviewed it already",
  authorUnknown:
    "it cannot be shown that none of Hail's agents wrote this change, and this reviewer must not review its own work",
} as const;

const UNAVAILABLE = "the host could not run this review as configured";
/** Stands for any other stored reason: that can be the model's own words, and this one goes into notices. */
const NO_RESULT = "the agent's review ended without a usable result";
const isHosts = (reason: string): boolean => Object.values<string>(AGENT_REASONS).includes(reason);
const SAME_RUNNER =
  "the review was run by the runner that wrote the change, and this reviewer requires a different one";
const UNKNOWN_RUNNER = "the review does not say which runner performed it";
const UNKNOWN_AUTHOR =
  "the host could not establish which agents wrote the change, so the review cannot be shown to be independent";

/**
 * Why a recorded review does not meet the independence rule, or null when it
 * does. Pure. Runner ids compare exactly.
 *
 * Under `different-runner` everything that is not known fails closed: a
 * missing reviewer runner, an author the host recorded as `unknown`, an
 * author runner without an id and a record with no author at all are
 * problems. Only an explicit `not-hail` author, or a named runner that differs
 * from the reviewing one, is independence.
 */
export function independenceProblem(record: IndependenceRecord): string | null {
  if (record.policy === "allow") return null;
  if (typeof record.reviewerRunner !== "string" || record.reviewerRunner.trim() === "") {
    return UNKNOWN_RUNNER;
  }
  const author = record.author as ReviewedAuthor | null | undefined;
  if (author === null || author === undefined) return UNKNOWN_AUTHOR;
  if (author.kind === "not-hail") return null;
  if (author.kind !== "runner") return UNKNOWN_AUTHOR;
  if (typeof author.runner !== "string" || author.runner.trim() === "") return UNKNOWN_AUTHOR;
  return author.runner === record.reviewerRunner ? SAME_RUNNER : null;
}

/**
 * Builds an agent reviewer. Its verdict is the newest recorded result for
 * this reviewer and this head (after the summon, when a receipt is given). No
 * record means no verdict: an agent run that crashed, timed out or returned
 * nothing parseable is never a pass.
 *
 * Independence is checked here again, on the stored record, whatever the
 * launcher did: under `different-runner` a result counts only when the record
 * names a reviewing runner that differs from the runner that wrote the change.
 * A record from the same runner, one that does not name its runner, or one
 * whose author the host could not establish is `unavailable`. That is never a pass and is not asked again. The rule and
 * both runner ids are returned with the verdict.
 */
export function createAgentReviewer(
  spec: AgentReviewerSpec,
  launcher: AgentReviewLauncher,
): ExternalReviewer {
  const { id, policy, independence } = spec;
  assertPolicy(id, policy);

  const verdictAt: ExternalReviewer["verdictAt"] = (activity, head, since) => {
    if (activity.head !== head) return { kind: "none" };
    const floor = since === null ? null : timeOf(since.at);
    const newest = (activity.agentReviews ?? [])
      .filter((r) => r.reviewerId === id && r.head === head && isAfter(r.at, floor))
      .sort((a, b) => (timeOf(a.at) ?? -Infinity) - (timeOf(b.at) ?? -Infinity))
      .at(-1);
    if (newest === undefined) return { kind: "none" };
    const result = newest.result;
    if (result.kind === "declined") {
      const reason = isHosts(result.reason) ? result.reason : NO_RESULT;
      return { kind: "declined", reason, retryable: result.retryable };
    }
    const record: IndependenceRecord = {
      policy: independence,
      reviewerRunner: newest.runner,
      author: newest.author,
    };
    if (result.kind === "unavailable") {
      return {
        kind: "unavailable",
        reason: isHosts(result.reason) ? `${UNAVAILABLE}: ${result.reason}` : UNAVAILABLE,
        independence: record,
      };
    }
    const problem = independenceProblem(record);
    if (problem !== null) return { kind: "unavailable", reason: problem, independence: record };
    if (result.kind === "approved") {
      return {
        kind: "approved",
        at: head,
        evidenceId: `agent:${newest.id}`,
        binding: "commit",
        independence: record,
      };
    }
    return { kind: "changes", at: head, findings: result.findings, independence: record };
  };

  return {
    id,
    policy,
    isMine: () => false,
    async summon(context) {
      assertSummonContext(context);
      await launcher.launch({
        reviewerId: id,
        pr: context.pr,
        head: context.head,
        attempt: context.attempt,
        independence,
      });
      return { head: context.head, attempt: context.attempt, at: context.now.toISOString() };
    },
    verdictAt,
    isSilent(activity, receipt, now) {
      if (verdictAt(activity, receipt.head, receipt).kind !== "none") return false;
      return windowElapsed(timeOf(receipt.at), now, policy.silenceMinutes);
    },
  };
}

import type { PrRef, Sha } from "../forge/types.js";
import { assertPolicy, isAfter, timeOf, windowElapsed } from "./shared.js";
import type { ExternalReviewer, ReviewerPolicy } from "./types.js";

/**
 * A second local agent acting as a reviewer. PLACEHOLDER: the shape is fixed
 * so chains can name such a reviewer, but nothing in Hail starts the agent
 * run or records its result yet.
 */
export interface AgentReviewerSpec {
  readonly kind: "agent";
  readonly id: string;
  readonly policy: ReviewerPolicy;
}

/** What the reviewer asks the host to do when summoned. */
export interface AgentReviewRequest {
  readonly reviewerId: string;
  readonly pr: PrRef;
  readonly head: Sha;
  readonly attempt: number;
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

/**
 * Builds an agent reviewer. Its verdict is the newest recorded result for
 * this reviewer and this head (after the summon, when a receipt is given). No
 * record means no verdict: an agent run that crashed, timed out or returned
 * nothing parseable is never a pass.
 */
export function createAgentReviewer(
  spec: AgentReviewerSpec,
  launcher: AgentReviewLauncher,
): ExternalReviewer {
  const { id, policy } = spec;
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
    if (result.kind === "approved") {
      return { kind: "approved", at: head, evidenceId: `agent:${newest.id}`, binding: "commit" };
    }
    if (result.kind === "changes") return { kind: "changes", at: head, findings: result.findings };
    return { kind: "declined", reason: result.reason, retryable: result.retryable };
  };

  return {
    id,
    policy,
    isMine: () => false,
    async summon(context) {
      await launcher.launch({
        reviewerId: id,
        pr: context.pr,
        head: context.head,
        attempt: context.attempt,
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

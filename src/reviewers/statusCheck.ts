import type { CheckConclusion } from "../forge/types.js";
import { assertPolicy, ReviewerSpecError, timeOf, windowElapsed } from "./shared.js";
import type { ExternalReviewer, ReviewerPolicy } from "./types.js";

/** A named check at the head commit acting as a reviewer: success is the approval. */
export interface StatusCheckSpec {
  readonly kind: "status-check";
  readonly id: string;
  /** Exact check name. */
  readonly check: string;
  /**
   * The system that must have produced the check. Set it where anyone who can
   * post a status could otherwise post one with the right name.
   */
  readonly source?: string;
  /** Conclusions that count as approval. Default `["success"]`; `skipped` and `neutral` pass only when listed. */
  readonly accept?: readonly CheckConclusion[];
  readonly policy: ReviewerPolicy;
}

const NEVER_ACCEPTABLE: readonly CheckConclusion[] = [
  "failure",
  "cancelled",
  "timed_out",
  "action_required",
  "unknown",
];

/**
 * Builds a reviewer from a check. The snapshot's checks are those at the
 * head, so a successful check is an approval bound to that commit. A check
 * that never reported is `none` (never a pass); a running one is `pending`;
 * a failed one is `changes`; a cancelled or timed-out one is a retryable
 * decline. With several results under one name, every one must be accepted.
 * It is never summoned: it runs by itself or not at all.
 */
export function createStatusCheckReviewer(spec: StatusCheckSpec): ExternalReviewer {
  const { id, policy, check, source } = spec;
  assertPolicy(id, policy);
  if (check.trim() === "") throw new ReviewerSpecError(id, "needs a check name");
  const accept = new Set<CheckConclusion>(spec.accept ?? ["success"]);
  const refused = NEVER_ACCEPTABLE.find((c) => accept.has(c));
  if (accept.size === 0 || refused !== undefined) {
    throw new ReviewerSpecError(
      id,
      `accept must list passing conclusions (not "${refused ?? ""}")`,
    );
  }

  const verdictAt: ExternalReviewer["verdictAt"] = (activity, head) => {
    if (activity.head !== head) return { kind: "none" };
    const runs = activity.checks.filter(
      (c) => c.name === check && (source === undefined || c.source === source),
    );
    if (runs.length === 0) return { kind: "none" };
    if (runs.some((c) => c.status !== "completed")) return { kind: "pending" };

    const conclusions = runs.map((c) => c.conclusion ?? "unknown");
    const failed = conclusions.find((c) => c === "failure" || c === "action_required");
    if (failed !== undefined) {
      const body = `Check "${check}" concluded ${failed} at this commit.`;
      return { kind: "changes", at: head, findings: [{ source: "check", id: check, body }] };
    }
    const interrupted = conclusions.find((c) => c === "cancelled" || c === "timed_out");
    if (interrupted !== undefined) {
      return { kind: "declined", reason: `check "${check}" was ${interrupted}`, retryable: true };
    }
    const other = conclusions.find((c) => !accept.has(c));
    if (other !== undefined) {
      const reason = `check "${check}" concluded ${other}, which is not configured as passing`;
      return { kind: "declined", reason, retryable: false };
    }
    return { kind: "approved", at: head, evidenceId: `check:${check}`, binding: "commit" };
  };

  return {
    id,
    policy,
    isMine: () => false,
    summon(context) {
      return Promise.resolve({
        head: context.head,
        attempt: context.attempt,
        at: context.now.toISOString(),
      });
    },
    verdictAt,
    isSilent(activity, receipt, now) {
      const kind = verdictAt(activity, receipt.head, receipt).kind;
      if (kind !== "none" && kind !== "pending") return false;
      // A check that never appears, or that stays queued, is silence once the window has passed.
      return windowElapsed(timeOf(receipt.at), now, policy.silenceMinutes);
    },
  };
}

import { assertSummonContext } from "./summonContext.js";
import { currentChecks } from "../forge/types.js";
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
   * The producer that must have reported the check: the stable producer
   * identity the forge adapter reports as `CheckRun.sourceId` (an app or
   * integration id), never a display name. Required, because a check name is
   * free text: a workflow added in the pull request itself, or anyone allowed
   * to post a status, can report under the same name.
   */
  readonly source: string;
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
 * Builds a reviewer from a check.
 *
 * Only results that state they are for the head, carry the configured name
 * and come from the configured producer are considered; a result that names
 * no producer, or another one, is not this reviewer's. Among those, the
 * newest run decides alone (highest attempt, then latest creation): a passing
 * re-run replaces an earlier failure, and a failing re-run replaces an
 * earlier pass. A check that never reported is `none` (never a pass); a
 * running one is `pending`; a failed one is `changes`; a cancelled or
 * timed-out one is a retryable decline. It is never summoned: it runs by
 * itself or not at all.
 */
export function createStatusCheckReviewer(spec: StatusCheckSpec): ExternalReviewer {
  const { id, policy, check, source } = spec;
  assertPolicy(id, policy);
  if (check.trim() === "") throw new ReviewerSpecError(id, "needs a check name");
  if (typeof source !== "string" || source.trim() === "") {
    throw new ReviewerSpecError(id, "needs the source (producer id) that reports the check");
  }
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
    // `currentChecks` keeps, per (producer, name), the newest result that names this head.
    const latest = currentChecks(activity.checks, head).find(
      (c) => c.name === check && c.sourceId === source,
    );
    if (latest === undefined) return { kind: "none" };
    if (latest.status !== "completed") return { kind: "pending" };

    const conclusion = latest.conclusion ?? "unknown";
    if (conclusion === "failure" || conclusion === "action_required") {
      const body = `Check "${check}" concluded ${conclusion} at this commit.`;
      return { kind: "changes", at: head, findings: [{ source: "check", id: check, body }] };
    }
    if (conclusion === "cancelled" || conclusion === "timed_out") {
      return { kind: "declined", reason: `check "${check}" was ${conclusion}`, retryable: true };
    }
    if (!accept.has(conclusion)) {
      const reason = `check "${check}" concluded ${conclusion}, which is not configured as passing`;
      return { kind: "declined", reason, retryable: false };
    }
    return { kind: "approved", at: head, evidenceId: `check:${check}`, binding: "commit" };
  };

  return {
    id,
    policy,
    isMine: () => false,
    // eslint-disable-next-line @typescript-eslint/require-await -- async so a refused context rejects
    async summon(context) {
      assertSummonContext(context);
      return { head: context.head, attempt: context.attempt, at: context.now.toISOString() };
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

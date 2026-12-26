import type { Sha } from "../forge/types.js";
import type { ChainVerdict, ExternalVerdict, FindingRef, ReviewerChain } from "./types.js";

/** What the host knows about one chain member for one head. */
export interface MemberState {
  readonly id: string;
  readonly verdict: ExternalVerdict;
  /** True when the reviewer's silence window has passed without an answer. */
  readonly silent: boolean;
  /** True when the host can still ask this reviewer again for this head. */
  readonly canSummonAgain: boolean;
}

/**
 * Why what a reviewer wrote for this head is no verdict, or null when there
 * is a verdict or nothing to explain. Pure.
 *
 * Invariant: the text is the host's, never the reviewer's words, so it can go into a notice.
 */
export function noVerdictReason(verdict: ExternalVerdict): string | null {
  return verdict.kind === "declined" || verdict.kind === "unavailable" ? verdict.reason : null;
}

/** A member's id with the reason why it gave no verdict. */
const withReason = ({ id, verdict }: MemberState): string =>
  `${id} (${noVerdictReason(verdict) ?? "no answer in time"})`;

/**
 * Validates a chain's shape. Pure. @returns null when the chain is usable, or
 * a host-written reason.
 *
 * Invariant: a `quorum` is a whole number with `1 <= quorum <= reviewers`. A
 * quorum of zero would approve with no reviewer at all, and one above the
 * chain length can never be met. Configuration loading calls this and
 * refuses to start; {@link evaluateChain} calls it again and answers
 * `stalled`, so a chain that slipped past loading still never approves.
 */
export function checkReviewerChain(chain: ReviewerChain): string | null {
  const ids = chain.reviewers;
  if (ids.length === 0) return "the reviewer chain has no reviewers";
  if (new Set(ids).size !== ids.length) return "the reviewer chain lists a reviewer twice";
  if (chain.mode !== "quorum") return null;
  if (!Number.isInteger(chain.quorum) || chain.quorum < 1 || chain.quorum > ids.length) {
    return `the reviewer chain needs a quorum between 1 and ${String(ids.length)}`;
  }
  return null;
}

/** How many approvals the rule of a valid chain asks for. */
function neededOf(chain: ReviewerChain): number {
  if (chain.mode === "quorum") return chain.quorum;
  return chain.mode === "all" ? chain.reviewers.length : 1;
}

/**
 * Whether the rule can no longer be met in the usual time: too few members
 * have approved `head` or can still answer within their silence limit. One
 * that is past it, or says that it cannot review now, may be asked again and
 * answer later, so the chain still waits; it is only late. Pure.
 */
export function isLate(chain: ReviewerChain, members: readonly MemberState[], head: Sha): boolean {
  const inTime = members.filter(({ verdict, silent }) => {
    if (verdict.kind === "approved" && verdict.at === head) return true;
    return !silent && verdict.kind !== "declined" && verdict.kind !== "unavailable";
  });
  return inTime.length < neededOf(chain);
}

/**
 * Combines the members' verdicts for `head` into one answer. Pure.
 *
 * - Any `changes` at head blocks approval, in every mode.
 * - Only an `approved` verdict that names `head` counts; one for another
 *   commit is treated as no answer.
 * - A member is out of the running when it is `unavailable`, when it declined for good, or when it
 *   declined or fell silent and cannot be asked again. When too few members
 *   remain to meet the rule the chain is `stalled`, so the host posts one
 *   notice instead of waiting for ever.
 * - A chain with no members, a member without state, a duplicate member or an
 *   impossible quorum is `stalled`. A misconfigured chain never approves.
 */
export function evaluateChain(
  chain: ReviewerChain,
  members: readonly MemberState[],
  head: Sha,
): ChainVerdict {
  const invalid = checkReviewerChain(chain);
  if (invalid !== null) return { kind: "stalled", reason: invalid };
  const ids = chain.reviewers;
  const needed = neededOf(chain);

  const byId = new Map(members.map((m) => [m.id, m]));
  const approvedBy: string[] = [];
  const waitingOn: string[] = [];
  const out: MemberState[] = [];
  const findings: FindingRef[] = [];
  for (const id of ids) {
    const member = byId.get(id);
    if (member === undefined) {
      return { kind: "stalled", reason: `reviewer "${id}" is in the chain but is not configured` };
    }
    const verdict = member.verdict;
    if (verdict.kind === "changes" && verdict.at === head) findings.push(...verdict.findings);
    else if (verdict.kind === "approved" && verdict.at === head) approvedBy.push(id);
    else if (verdict.kind === "unavailable") out.push(member);
    else if (verdict.kind === "declined" && !verdict.retryable) out.push(member);
    else if ((verdict.kind === "declined" || member.silent) && !member.canSummonAgain)
      out.push(member);
    else waitingOn.push(id);
  }

  if (findings.length > 0) return { kind: "changes", at: head, findings };
  if (approvedBy.length >= needed) return { kind: "approved", at: head, by: approvedBy };
  if (approvedBy.length + waitingOn.length < needed) {
    return {
      kind: "stalled",
      reason: `${String(needed)} approval(s) needed, ${String(approvedBy.length)} given, and none can be expected from: ${out.map(withReason).join(", ")}`,
    };
  }
  return { kind: "waiting", on: waitingOn };
}

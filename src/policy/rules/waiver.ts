import type { PrSnapshot } from "../../pipeline/types.js";
import type { RuleId } from "./params.js";
import type { RuleDefinition, RuleWaivableBy } from "./types.js";

/**
 * A human's decision that one rule does not apply to one pull request at one
 * commit, for a limited time. Storing and granting waivers is another
 * module's job; this is the shape the rule predicates consume.
 *
 * A waiver is granted by an authorised command (action `waive`, and the role
 * the rule names in `waivableBy`), is audited by whoever stores it, and
 * binds to the head it was granted for: a new commit voids it.
 */
export interface RuleWaiver {
  readonly rule: RuleId;
  /** The pull request, as its thread key. */
  readonly threadKey: string;
  /** The head commit the waiver was granted for. */
  readonly head: string;
  /** The stable account id of the person who granted it. Never a login. */
  readonly grantedBy: string;
  readonly expiresAt: Date;
}

/** A role as the authorization module orders them. */
export type WaiverRole = "none" | "contributor" | "maintainer" | "operator";

const RANK: readonly WaiverRole[] = ["none", "contributor", "maintainer", "operator"];

/**
 * True when an account holding `role` may waive a rule with this
 * `waivableBy`. The command layer asks this after the permission matrix
 * allowed the `waive` action; a rule nobody can waive stays unwaivable
 * whatever the matrix says.
 */
export function mayWaiveRule(waivableBy: RuleWaivableBy, role: WaiverRole): boolean {
  if (waivableBy === "nobody") return false;
  const have = RANK.indexOf(role);
  return have >= 0 && have >= RANK.indexOf(waivableBy);
}

/**
 * True when `waiver` lifts `rule` for this snapshot: same rule, same pull
 * request, exactly the current head, a named grantor, not yet expired at the
 * moment the snapshot was taken, and a rule that can be waived at all.
 * Anything else, including an invalid expiry, is no waiver.
 */
export function waiverApplies(
  waiver: RuleWaiver,
  rule: Pick<RuleDefinition, "id" | "waivableBy">,
  snapshot: Pick<PrSnapshot, "threadKey" | "takenAt">,
  head: string,
): boolean {
  return (
    rule.waivableBy !== "nobody" &&
    waiver.rule === rule.id &&
    waiver.threadKey === snapshot.threadKey &&
    waiver.head === head &&
    waiver.grantedBy.trim().length > 0 &&
    waiver.expiresAt.getTime() > snapshot.takenAt.getTime()
  );
}

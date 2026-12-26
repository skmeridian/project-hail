/**
 * Who may not take a turn. One rule for every role an agent can take, so a
 * reviewer, a fixer and an agent used as an external reviewer cannot each
 * have their own idea of "independent". Pure.
 */
import type { Bar, Independence } from "./types.js";

/** What the agents a setting keeps away did, to complete "every agent that could take the role ...". */
const DID = {
  "review.distinct_from_fixer": "wrote the change under review",
  "fix.distinct_from_reviewer": "raised the findings to answer",
  "reviewers.distinct_from_fixer": "wrote the change under review",
  "reviewers.distinct_from_reviewer": "did the internal review of this commit",
} as const;

/** A setting that asks for another agent than the one that did the earlier work. */
export type IndependenceSetting = keyof typeof DID;

/**
 * The bar one setting puts up; none when it is `off` or no agent did the
 * earlier work (a person did, say).
 *
 * Invariant: the only source of `AssignmentInput.bars`. `assign` applies
 * them to the rotation and to failover alike.
 *
 * @param agents runner ids from Hail's own records, never from a comment or a commit
 */
export function barsFor(
  setting: IndependenceSetting,
  strength: Independence,
  agents: readonly string[],
): Bar[] {
  if (strength === "off" || agents.length === 0) return [];
  return [{ setting, strength, agents: [...new Set(agents)], did: DID[setting] }];
}

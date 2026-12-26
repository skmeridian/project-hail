import type { EffectLedger } from "../../core/types.js";
import { rowInMode } from "../handlers/effect.js";
import { fixClaimsKeys } from "../handlers/fixClaims.js";
import { FIX_SIZE_EFFECT, parseFixSizeRow } from "./fixGrowth.js";

/** How many rounds at one commit are forgiven at most. Fixed: a host that is never repaired must not buy rounds. */
export const MAX_FORGIVEN_ROUNDS = 2;

/** The rounds of the fixer at one commit, as the step ledger counted them. */
export interface RoundsAtCommit {
  readonly threadKey: string;
  readonly head: string;
  readonly rounds: number;
  readonly shadow: boolean;
}

/**
 * How many of the fixer's rounds at a commit do not count there, because the
 * host could not check what they made.
 *
 * Invariants:
 * - Only the mark of the host counts (`unjudged` in the round's row). No text
 *   of an agent, a check or a pull request can set it.
 * - At most {@link MAX_FORGIVEN_ROUNDS}, whatever the rows say.
 * - For the limit at one commit alone. The rounds of the whole pull request
 *   and the budget count every round, since each one cost a model run.
 * - A row that is missing or cannot be read forgives nothing.
 */
export async function forgivenRounds(
  effects: Pick<EffectLedger, "get">,
  { threadKey, head, rounds, shadow }: RoundsAtCommit,
): Promise<number> {
  let marked = 0;
  for (const key of fixClaimsKeys(head, rounds)) {
    const row = await rowInMode(effects, { threadKey, kind: FIX_SIZE_EFFECT, key }, shadow);
    if (parseFixSizeRow(row?.detail)?.unjudged !== undefined) marked += 1;
    if (marked === MAX_FORGIVEN_ROUNDS) break;
  }
  return marked;
}

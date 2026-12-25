/**
 * The record of what the host judged of the fixer's answers, one row per fix
 * round: `{ claims: [{ fingerprint, claimed, judged }] }`, host-computed
 * values only. The loop governor reads it to see a finding return after a
 * fix round.
 */
export const FIX_CLAIMS_EFFECT = "fix-claims";

/**
 * The key of one round's record. `round` is the count the step ledger gave
 * that round at this head, from 1.
 *
 * Invariant: no two rounds share a key, so a second round at a head that did
 * not move never loses its judgement to the first. The first round keeps the
 * bare head as its key, as rows of earlier versions have it.
 */
export function fixClaimsKey(headSha: string, round: number): string {
  return round <= 1 ? headSha : `${headSha}:${String(round)}`;
}

/** The keys of every round that ran at a head. */
export function fixClaimsKeys(headSha: string, rounds: number): string[] {
  return Array.from({ length: rounds }, (_, index) => fixClaimsKey(headSha, index + 1));
}

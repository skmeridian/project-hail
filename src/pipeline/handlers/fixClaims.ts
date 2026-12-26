import { ROUND_STEPS } from "../limits/roundSteps.js";
import type { Scope } from "./common.js";
import { isDone } from "./effect.js";
import type { AgentStepDeps } from "./ports.js";

/**
 * The record of what the host judged of the fixer's answers, one row per fix
 * round: `{ claims: [{ fingerprint, claimed, judged }], unstable?, old?, unreliable? }`,
 * host-computed values only. `unstable` names the configured commands that
 * failed first and then passed on the same commit; `old` those in which tests
 * failed that fail without the fix too, and how many: `{ command, count }`;
 * `unreliable`, in the same form, tests that failed in one of two runs and did
 * not fail without the fix. The loop governor reads the claims to see a
 * finding return after a fix round.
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

/**
 * Whether a round of the fixer was judged at a commit: a head, or a commit
 * that shadow mode stored.
 *
 * Invariant: every round there is asked for in the repository's current mode,
 * so a round of shadow mode never stands for a live one.
 */
export async function answeredAt(
  deps: Pick<AgentStepDeps, "kit" | "steps">,
  scope: Pick<Scope, "host" | "repo">,
  threadKey: string,
  commit: string,
): Promise<boolean> {
  const rounds = await deps.steps.read({ threadKey, headSha: commit, step: ROUND_STEPS.fix });
  for (const key of fixClaimsKeys(commit, rounds)) {
    const record = { threadKey, kind: FIX_CLAIMS_EFFECT, key, head: commit };
    if (await isDone(deps.kit, scope, record)) return true;
  }
  return false;
}

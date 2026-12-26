/**
 * Which agents wrote a head that Hail's fixer pushed. Recorded by the fix
 * step, read by the review step, and never inferred from anything else.
 */
import type { EffectLedger } from "../../core/types.js";
import type { AgentStepDeps } from "./ports.js";
import type { Scope } from "./common.js";
import { markDone } from "./effect.js";

/** The record of the agents behind a pushed head, keyed by that head: `{ runners: [id, ...], startHead }`. */
export const FIX_AUTHOR_EFFECT = "fix-author";

/**
 * How the push of a recorded commit ended, keyed by that commit: `{ outcome }`.
 * Absent when the outcome is not known (the push said so, or the job died).
 */
export const FIX_PUSH_OUTCOME_EFFECT = "fix-push-outcome";

/**
 * Records who wrote `head`, which must be a commit the host is about to push.
 *
 * `startHead` is where the round began: the commits after it are the push.
 *
 * Invariant: called before the push. The commit id is known then, so a crash
 * right after the push cannot leave Hail's own commit without an author. A
 * record for a commit that never arrives is harmless: no pull request has
 * that head.
 */
export function recordAuthors(
  deps: AgentStepDeps,
  scope: Scope,
  threadKey: string,
  head: string,
  runners: readonly string[],
  startHead: string,
): Promise<void> {
  const key = { threadKey, kind: FIX_AUTHOR_EFFECT, key: head, head };
  return markDone(deps.kit, scope, key, { runners: [...new Set(runners)], startHead });
}

/**
 * The agents that wrote `head`; empty when Hail's fixer did not push it.
 *
 * @throws when the store cannot be read or the record names nobody: an
 * unknown author is never read as "no author".
 */
export async function authorsOf(
  deps: AgentStepDeps,
  threadKey: string,
  head: string,
): Promise<readonly string[]> {
  const row = await deps.kit.effects.get(threadKey, FIX_AUTHOR_EFFECT, head);
  // Unconfirmed: the job died before it pushed.
  if (row?.state !== "confirmed") return [];
  const runners: unknown = row.detail?.["runners"];
  const ids = Array.isArray(runners) ? runners.filter((id) => typeof id === "string") : [];
  if (ids.length === 0) throw new Error("the record of who wrote the head names no agent");
  return ids;
}

/** The commit at which the fix that pushed `head` began; null when Hail's fixer did not push it. */
export async function startOfOwnPush(
  effects: Pick<EffectLedger, "get">,
  threadKey: string,
  head: string,
): Promise<string | null> {
  const row = await effects.get(threadKey, FIX_AUTHOR_EFFECT, head);
  // Unconfirmed: the job died before it pushed.
  const from = row?.state === "confirmed" ? row.detail?.["startHead"] : undefined;
  return typeof from === "string" ? from : null;
}

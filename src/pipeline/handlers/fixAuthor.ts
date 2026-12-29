/**
 * Which agents wrote a head that Hail's fixer pushed. Recorded by the fix
 * step, read by the review step, and never inferred from anything else.
 */
import type { EffectLedger } from "../../core/types.js";
import type { AgentStepDeps } from "./ports.js";
import type { Scope } from "./common.js";
import { markDone } from "./effect.js";

/**
 * The record of the agents behind a pushed head, keyed by that head:
 * `{ runners: [id, ...], startHead, commits? }`. `commits`, when present, is
 * every commit the push brings, from `startHead` exclusive to the head
 * inclusive. An older row without it vouches for the head only. `build: true`
 * marks the first commit of a pull request that Hail built ({@link buildersOf}).
 */
export const FIX_AUTHOR_EFFECT = "fix-author";

/**
 * How the push of a recorded commit ended, keyed by that commit: `{ outcome }`.
 * Absent when the outcome is not known (the push said so, or the job died).
 * `not-sent` means a check refused the push and nothing left; a later known
 * outcome replaces it.
 */
export const FIX_PUSH_OUTCOME_EFFECT = "fix-push-outcome";

/**
 * The record of a branch update, keyed by the merge commit it makes:
 * `{ from, base }`. Written before the push, when the commit id is known, so
 * a job that died right after its push finds out what it had done.
 */
export const UPDATE_PUSH_EFFECT = "update-push";

/**
 * The same record for a merge whose conflict an agent settled. A kind of its
 * own, because such a commit names somebody new: that agent wrote part of it.
 */
export const RESOLVE_PUSH_EFFECT = "resolve-push";

/**
 * Records who wrote `head`, which must be a commit the host is about to push,
 * the commit `startHead` that the fix began at, and, when `commits` is given,
 * every commit the push brings.
 *
 * Invariant: called before the push. The commit id is known then, so a crash
 * right after the push cannot leave Hail's own commit without an author. A
 * record for a commit that never arrives does no harm: the push was refused
 * or never sent, so no pull request has that id, and nothing on one matches
 * the row. The outcome of the push is not consulted. A row written in shadow
 * mode is flagged and vouches for nothing, because that commit was never pushed.
 */
export function recordAuthors(
  deps: AgentStepDeps,
  scope: Scope,
  threadKey: string,
  head: string,
  runners: readonly string[],
  startHead: string,
  commits?: readonly string[],
): Promise<void> {
  const key = { threadKey, kind: FIX_AUTHOR_EFFECT, key: head, head };
  return markDone(deps.kit, scope, key, {
    runners: [...new Set(runners)],
    startHead,
    ...(commits === undefined ? {} : { commits: [...commits] }),
  });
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

/**
 * The agents that built the pull request from an issue; empty when Hail did
 * not. Almost all of the change stays theirs, however often it was fixed.
 */
export async function buildersOf(
  deps: AgentStepDeps,
  threadKey: string,
): Promise<readonly string[]> {
  const rows = await deps.kit.effects.list(FIX_AUTHOR_EFFECT, { threadKey });
  return rows.flatMap(({ state, detail }) => {
    const runners: unknown = detail?.["runners"];
    if (state !== "confirmed" || detail?.["build"] !== true || !Array.isArray(runners)) return [];
    return runners.filter((id) => typeof id === "string");
  });
}

/** The commit from which Hail made `head`, by a fix or an update from the base; null when Hail did not push it. */
export async function startOfOwnPush(
  effects: Pick<EffectLedger, "get">,
  threadKey: string,
  head: string,
): Promise<string | null> {
  const row = await effects.get(threadKey, FIX_AUTHOR_EFFECT, head);
  // Unconfirmed: the job died before it pushed.
  const from = row?.state === "confirmed" ? row.detail?.["startHead"] : undefined;
  if (typeof from === "string") return from;
  // An update of a head that a person wrote has no agent to record as its author.
  const update = await effects.get(threadKey, UPDATE_PUSH_EFFECT, head);
  const start = update?.state === "confirmed" ? update.detail?.["from"] : undefined;
  return typeof start === "string" ? start : null;
}

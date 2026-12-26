/**
 * Which external reviewer a commit belongs to when a repository's reviewers
 * take turns instead of all being asked.
 */
import type { VerdictRecord } from "../../core/types.js";
import { preferenceOrder } from "../../runners/assignment.js";
import type { Scope } from "./common.js";
import { recordFact, standingRow } from "./effect.js";
import type { ExternalReviewSetup, StageDeps } from "./stageKit.js";

/** The record of the reviewer a head belongs to: key and head are the commit, detail `{ reviewer }`. */
export const SEAT_EFFECT = "external-seat";

/**
 * Whose turns the earlier commits used, oldest first: one turn per commit
 * that got a verdict from one of `reviewers`. Pure.
 *
 * Invariant: only a verdict is a turn. A reviewer that never answered, that
 * declined, or whose approval was carried over from another commit used none.
 */
export function seatTurns(
  history: readonly VerdictRecord[],
  reviewers: readonly string[],
  head: string,
): string[] {
  const byHead = new Map<string, string>();
  for (const { source, headSha, carriedFrom } of history) {
    if (carriedFrom !== undefined || headSha === head || !reviewers.includes(source)) continue;
    if (!byHead.has(headSha)) byHead.set(headSha, source);
  }
  return [...byHead.values()];
}

/**
 * The set-up for one head: unchanged when every reviewer is asked, and
 * narrowed to the one whose turn it is when they rotate.
 *
 * Invariants:
 * - A commit keeps its reviewer. The first choice is stored (`claim`) before
 *   anybody is asked, and every later reading, the merge gate's included,
 *   uses it: no other reviewer's answer can stand in for it.
 * - A stored reviewer that is no longer configured is replaced by the one
 *   whose turn it is now, so a changed configuration cannot strand a commit.
 * - Without `claim` nothing is written.
 */
export async function seated(
  deps: StageDeps,
  target: Scope,
  setup: ExternalReviewSetup,
  { threadKey, head, claim }: { threadKey: string; head: string; claim: boolean },
): Promise<ExternalReviewSetup> {
  const every = setup.rotateEveryRounds ?? 0;
  const { reviewers } = setup.chain;
  if (every <= 0 || reviewers.length < 2) return setup;
  const narrowed = (id: string): ExternalReviewSetup => ({
    ...setup,
    chain: { mode: "all", reviewers: [id] },
  });
  const key = { threadKey, kind: SEAT_EFFECT, key: head, head };
  const stored = (await standingRow(deps, target, key))?.detail?.["reviewer"];
  if (typeof stored === "string" && reviewers.includes(stored)) return narrowed(stored);
  const turns = seatTurns(await deps.verdicts.history(threadKey), reviewers, head);
  // The rule by which agents take turns, applied to reviewers.
  const [next] = preferenceOrder(
    {
      ...{ role: "external-reviewer", profile: "read-only", failover: [] },
      ...{ runners: reviewers, rotateEveryRounds: every },
    },
    turns,
  );
  if (next === undefined) return setup;
  if (claim) await recordFact(deps, target, key, { reviewer: next });
  return narrowed(next);
}

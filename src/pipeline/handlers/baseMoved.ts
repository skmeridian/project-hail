/**
 * What a change of the base branch does to approvals by people.
 *
 * The code host keeps an approval when a pull request is pointed at another
 * base branch, but the person approved another change (ADR 0014). An approval
 * names no base, so the time decides: one from before the change is void.
 */
import type { ApprovalSummary, PullRequest } from "../../forge/types.js";
import { readable } from "../types.js";
import type { PrSnapshot, Readable, VoidedApprovals } from "../types.js";

import type { StageDeps } from "./stageKit.js";

/** Effect kind of the base branch a pull request was last seen on, whatever its head: one row, {@link ROW}. */
export const BASE_MOVED_EFFECT = "base-moved";
const ROW = "pull";

type BasePull = Pick<PullRequest, "baseBranch" | "updatedAt">;
type MoveDeps = Pick<StageDeps, "effects">;

/** The last change of the base branch. */
export interface BaseMove {
  readonly from: string;
  readonly to: string;
  /** The code host's time when Hail saw it: the change itself is not later than this. */
  readonly at: string;
  readonly noted: boolean;
}

/** The branch on record, and the last change up to now, on record or not. */
async function look(
  deps: MoveDeps,
  threadKey: string,
  pull: BasePull,
): Promise<{ readonly known: boolean; readonly move: BaseMove | null }> {
  const row = await deps.effects.get(threadKey, BASE_MOVED_EFFECT, ROW);
  const { branch, from, at } = row?.detail ?? {};
  const to = pull.baseBranch;
  if (typeof branch !== "string") return { known: false, move: null };
  if (branch !== to) {
    return { known: false, move: { from: branch, to, at: pull.updatedAt, noted: false } };
  }
  const moved = typeof from === "string" && typeof at === "string";
  return { known: true, move: moved ? { from, to, at, noted: true } : null };
}

/** The last change of the base branch, or null when Hail saw none. Reads only. */
export async function baseMove(
  deps: MoveDeps,
  threadKey: string,
  pull: BasePull,
): Promise<BaseMove | null> {
  return (await look(deps, threadKey, pull)).move;
}

/**
 * Writes down the base branch of `pull`, and when it became another one.
 *
 * Invariants: safe to repeat, and independent of the write mode. The row
 * belongs to the pull request and not to a head, because some code hosts keep
 * an approval across commits as well.
 */
export async function noteMove(deps: MoveDeps, threadKey: string, pull: BasePull): Promise<void> {
  const { known, move } = await look(deps, threadKey, pull);
  if (known) return;
  await deps.effects.confirm(threadKey, BASE_MOVED_EFFECT, ROW, {
    branch: pull.baseBranch,
    ...(move === null ? {} : { from: move.from, at: move.at }),
  });
}

/**
 * The approvals that still count after `move`, and what it voided. Pure.
 *
 * Invariants:
 * - An approval counts only when it was given after the change was seen. One
 *   given between the change and that moment is void too, and one whose time
 *   cannot be read as well.
 * - A request for changes stays: a change of the base lifts no stop.
 */
export function afterMove(
  approval: Readable<ApprovalSummary>,
  move: BaseMove | null,
): Pick<PrSnapshot, "approval" | "voided"> {
  if (move === null || !approval.ok) return { approval };
  const limit = Date.parse(move.at);
  const before = approval.value;
  const approvers = before.approvers.filter(
    ({ state, at }) => state !== "approved" || Date.parse(at) > limit,
  );
  if (approvers.length === before.approvers.length) return { approval };
  const { from, to, noted, at } = move;
  const voided: VoidedApprovals = { from, to, noted, at, before };
  return { approval: readable({ ...before, approvers }), voided };
}

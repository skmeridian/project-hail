/**
 * The base branch Hail last saw at a commit, and what a change of it means.
 *
 * Hail's own reviews name their base (`reviewedBase.ts`). An external reviewer
 * names only the commit, so for its answers the time decides: one from before
 * the change was given on another base and does not count (ADR 0014).
 */
import type { JsonObject } from "../../core/types.js";
import { RateLimited } from "../../forge/types.js";
import type { PullRequest } from "../../forge/types.js";
import type { PrActivity } from "../../reviewers/types.js";

import { noteMove } from "./baseMoved.js";
import type { Scope } from "./common.js";
import { OWN_SOURCES } from "./reviewAtHead.js";
import { diffHash } from "./reviewedBase.js";
import type { StageDeps } from "./stageKit.js";

/** Effect kind of the base last seen at a head: key = the head, detail {@link SeenBase}. */
export const BASE_SEEN_EFFECT = "base-seen";

/** The base as it was seen last. */
interface SeenBase {
  readonly branch: string;
  /** Hash of the diff there. Null: it could not be read, so it is the same as no other. */
  readonly diff: string | null;
  /** The last change of the base at this head that gave another diff, or null. */
  readonly change: BaseChange | null;
}

/** When the base of a head became another one. */
export interface BaseChange {
  /** The code host's time: an external answer from up to then does not count. */
  readonly since: string;
  /** Hail's own time when it noticed: a request sent before then is not waited for. */
  readonly noted: string;
}

const same = (was: SeenBase, diff: string | null): boolean =>
  was.diff !== null && was.diff === diff;

type BasePull = Pick<PullRequest, "baseBranch" | "headSha" | "updatedAt">;
type BaseDeps = Pick<StageDeps, "effects" | "verdicts" | "clock">;

const rowOf = (row: { readonly detail?: JsonObject | null } | null): SeenBase | null => {
  const { branch, diff, since, noted } = row?.detail ?? {};
  const text = (value: unknown): string | null => (typeof value === "string" ? value : null);
  const change = typeof since === "string" && typeof noted === "string" ? { since, noted } : null;
  return typeof branch === "string" ? { branch, diff: text(diff), change } : null;
};

/**
 * What is true of the base now: the row to store, and whether it is news.
 *
 * Invariants:
 * - The diff is read only for a head without a row and when the branch is
 *   another one. One that cannot be read is never "the same", and stops nothing:
 *   a change too large to read still gets its notice from the review.
 * - Another branch with the very same diff changes no answer.
 * - A head that has external answers on record and no row was judged before
 *   Hail wrote the base down. Those answers do not count, as after a change.
 */
async function look(
  deps: BaseDeps,
  scope: Pick<Scope, "host" | "pr">,
  threadKey: string,
  pull: BasePull,
): Promise<{ readonly now: SeenBase; readonly was: SeenBase | null }> {
  const { baseBranch: branch, headSha: head } = pull;
  const was = rowOf(await deps.effects.get(threadKey, BASE_SEEN_EFFECT, head));
  if (was?.branch === branch) return { now: was, was };
  const diff = await scope.host.prs.diff(scope.pr).then(diffHash, (error: unknown) => {
    if (error instanceof RateLimited) throw error;
    return null;
  });
  const change = { since: pull.updatedAt, noted: deps.clock.now().toISOString() };
  if (was !== null) {
    return { now: { branch, diff, change: same(was, diff) ? was.change : change }, was };
  }
  const judged = (await deps.verdicts.atHead(threadKey, head)).some(
    ({ source }) => !OWN_SOURCES.includes(source),
  );
  return { now: { branch, diff, change: judged ? change : null }, was };
}

/**
 * The change of the base that the external answers at this head must be newer
 * than, or null. Reads only, so the gate can ask before anybody noted it.
 */
export async function baseChange(
  deps: BaseDeps,
  scope: Pick<Scope, "host" | "pr">,
  threadKey: string,
  pull: BasePull,
): Promise<BaseChange | null> {
  return (await look(deps, scope, threadKey, pull)).now.change;
}

/**
 * Writes down the base of `pull`, and clears what stood at its head when the
 * pull request was pointed at another branch: `clear` voids the stops, and
 * is told whether the external reviewers have to be asked again, which only
 * another diff needs. Returns true when the thread has to start over.
 *
 * Invariants:
 * - The row is written last. A crash before it repeats the clearing.
 * - It is independent of the write mode: which base was seen is a fact, and
 *   an answer from before the change counts in no mode.
 */
export async function noteBase(
  deps: BaseDeps,
  scope: Pick<Scope, "host" | "pr">,
  threadKey: string,
  pull: BasePull,
  clear: (askAgain: boolean) => Promise<void>,
): Promise<boolean> {
  await noteMove(deps, threadKey, pull);
  const { now, was } = await look(deps, scope, threadKey, pull);
  if (now === was) return false;
  const head = pull.headSha;
  const changed = was !== null || now.change !== null;
  if (changed) await clear(was === null || !same(was, now.diff));
  await deps.effects.reserve(threadKey, BASE_SEEN_EFFECT, head, head);
  await deps.effects.confirm(threadKey, BASE_SEEN_EFFECT, head, {
    ...{ branch: now.branch, diff: now.diff },
    ...now.change,
  });
  return changed;
}

/**
 * The activity without the external answers from before the change. Pure.
 *
 * Invariants: an answer without a time does not count, because nobody can say
 * that it is newer, and a check is as old as its start. Review threads stay, because an open finding stays open
 * whatever the base is.
 */
export function answersSince(activity: PrActivity, change: BaseChange | null): PrActivity {
  if (change === null) return activity;
  const limit = Date.parse(change.since);
  const newer = (...times: readonly (string | undefined)[]): boolean =>
    times.some((time) => time !== undefined && Date.parse(time) > limit);
  const { agentReviews } = activity;
  return {
    ...activity,
    comments: activity.comments.filter((one) => newer(one.createdAt, one.updatedAt)),
    reviews: activity.reviews.filter((one) => newer(one.submittedAt)),
    checks: activity.checks.filter((one) =>
      newer(one.startedAt ?? one.createdAt ?? one.completedAt),
    ),
    ...(agentReviews === undefined
      ? {}
      : { agentReviews: agentReviews.filter((one) => newer(one.at)) }),
  };
}

/**
 * Whether a trusted person's request for changes may start the fixer by
 * itself (`fix.on_change_request`). The router, the gate and the fixer ask the
 * same function, so the gate never sends a job the fixer finds no reason for.
 */
import { readTrustedRequests } from "./changeRequests.js";
import type { Scope } from "./common.js";
import type { HandlerDeps } from "./deps.js";
import { isDone, markDone } from "./effect.js";
import type { EditState, PullRequest } from "../../forge/types.js";

/** Why the gate sends a head to the fixer for a request. Also the reason of the gate's notice. */
export const CHANGES_REQUESTED = "changes-requested";

/** The record that a review was handed to a run of the fixer, keyed by the review id. */
export const REQUEST_HANDED_ON_EFFECT = "fix-request-handed-on";

/** True for a text that is as its author posted it, and that nobody hid. */
const asPosted = ({ edited, minimized }: EditState): boolean =>
  edited === false && minimized !== true;

/**
 * The ids of the requests by trusted accounts that stand, ask for something,
 * and are as they were posted: neither the review nor an open comment of the
 * reviewer in it was changed or hidden, by whomever.
 */
async function untouchedRequests(
  deps: HandlerDeps,
  scope: Scope,
  threadKey: string,
): Promise<string[]> {
  const requests = await readTrustedRequests(deps, scope, threadKey);
  if (requests.length === 0) return [];
  const texts = (await scope.host.reviews.texts?.(scope.pr)) ?? [];
  const threads = await scope.host.threads.list(scope.pr);
  return requests.flatMap(({ id, author }) => {
    const text = texts.find(({ reviewId }) => reviewId === id);
    const comments = threads.filter(
      (thread) => !thread.resolved && thread.reviewId === id && thread.author?.id === author.id,
    );
    if (text === undefined || ![text, ...comments].every(asPosted)) return [];
    return [text, ...comments].some(({ body }) => body.trim() !== "") ? [id] : [];
  });
}

/**
 * The ids of the reviews that may start the fixer now. Empty while the
 * setting is off, which is the default.
 *
 * Invariants:
 * - Only a review by a person who may use the fix command counts, by account
 *   id. A role that cannot be read is a stranger's. A bot never counts.
 * - Each review starts the fixer at most once, on whatever head: one that any
 *   run was handed before gives nothing (`recordHandedOn`).
 * - A text that was changed after it was posted starts nothing, also when its
 *   author changed it, and neither does one of which the code host cannot say.
 * - Never for a head in a fork, where Hail cannot push. Holds and the author
 *   of the pull request are judged by the gate and by the fixer.
 * - A read that fails throws; it is never "nothing asks".
 */
export async function requestsThatStart(
  deps: HandlerDeps,
  scope: Scope,
  threadKey: string,
  pull: Pick<PullRequest, "headIsFork">,
): Promise<string[]> {
  if (!scope.settings.fixOnChangeRequest || pull.headIsFork) return [];
  const starting: string[] = [];
  for (const id of await untouchedRequests(deps, scope, threadKey)) {
    const row = { threadKey, kind: REQUEST_HANDED_ON_EFFECT, key: id };
    if (!(await isDone(deps, scope, row))) starting.push(id);
  }
  return starting;
}

/**
 * Whether every request that started a round still stands as it was. Roles are
 * read again, and the code host is asked again about the account's access. What
 * the job knows is not used: a run can take long.
 */
export async function stillRequested(
  deps: HandlerDeps,
  scope: Scope,
  threadKey: string,
  reviewIds: readonly string[],
): Promise<boolean> {
  const permissions = deps.permissions(scope.repo.forgeId);
  const fresh = { ...scope, permissions, roles: new Map() };
  const now = await untouchedRequests(deps, fresh, threadKey);
  return reviewIds.every((id) => now.includes(id));
}

/**
 * Records that a run is handed these reviews. Written before the run, so a
 * crash in it cannot start a second one; a person's command always can.
 */
export async function recordHandedOn(
  deps: HandlerDeps,
  scope: Scope,
  threadKey: string,
  reviewIds: ReadonlySet<string>,
): Promise<void> {
  for (const key of reviewIds) {
    await markDone(deps, scope, { threadKey, kind: REQUEST_HANDED_ON_EFFECT, key });
  }
}

/** Follows the pull request of a build until it is merged or closed. */
import type { BuildItem, BuildItemPatch, BuildItemState } from "../../core/buildItems.js";
import { TransientError } from "../../core/types.js";
import type { NewJob } from "../../core/types.js";
import { formatDedupeKey } from "../../util/threadKey.js";
import { isHostError, threadKeyFor } from "../../forge/types.js";
import type { PullRequest } from "../../forge/types.js";
import type { BuildScope } from "./buildFacts.js";

/** An open pull request is looked at this often, also when no event says that it changed. */
export const FOLLOW_MS = 30 * 60_000;
/**
 * A merge closes the issue itself, and that can be seen before the pull
 * request reads as merged. Only an issue that is still closed after this long,
 * with the pull request still open, was closed by a person.
 */
export const GOES_ON_MS = 5 * 60_000;
const GOES_ON = "build-pull-goes-on";
/** A pull request that is not found is asked for once more after this long. */
export const GONE_MS = 5 * 60_000;
/** A closed one is looked at this often, for this long, because the event of a reopening can be lost. */
export const REOPEN_LOOK_MS = 6 * 60 * 60_000;
const REOPEN_FOR_MS = 14 * 24 * 60 * 60_000;

/** What the consent of a pull request says about a change by somebody else. */
export interface ForeignChange {
  readonly head: string;
  readonly by: string | null;
  /** Of Hail's own wording. */
  readonly detail: string;
}

/** What the look at the issue lends to this work. */
export interface FollowSteps {
  /** Writes the row from the revision that was read. False: it has moved on. */
  move(row: BuildItem, to: BuildItemState, patch: BuildItemPatch): Promise<boolean>;
  /** From `stopped` back to `open`, and queues `next`, both or neither. */
  goOn(row: BuildItem, patch: BuildItemPatch, next: NewJob | null): Promise<boolean>;
  /** Says a stored reason on the issue, once a round. */
  tell(reason: string): Promise<void>;
  /** Says on the pull request that somebody else changed its branch, once per head. */
  changed(pull: PullRequest, by: ForeignChange): Promise<void>;
}

/** Null: the row has moved on. */
type Followed = { readonly code: string; readonly sentence: string } | null;

const later = ({ now }: BuildScope, ms: number): Date => new Date(now().getTime() + ms);

/** What starts the work on a pull request as soon as the row is `open`: the same as an event of the code host. */
export function firstJob(
  { deps, repo, settings: { consent } }: BuildScope,
  { ref }: PullRequest,
): NewJob {
  const threadKey = threadKeyFor(ref, deps.forges.defaultForgeId);
  const label = consent.mode === "label" ? { label: consent.label } : null;
  const kind = label === null ? "pr.opened" : "pr.labeled";
  return {
    ...{ kind, threadKey, dedupeKey: formatDedupeKey(threadKey, kind, "build") },
    payload: { forgeId: repo.forgeId, repo: repo.slug, action: kind.slice("pr.".length), ...label },
  };
}

/** Null: the pull request is gone, and its repository can be read. */
async function readPull({ host, repo }: BuildScope, number: number): Promise<PullRequest | null> {
  try {
    return await host.prs.get({ repo, number });
  } catch (error) {
    if (!isHostError(error, "not_found")) throw error;
  }
  try {
    await host.repo.defaultBranch(repo);
  } catch (error) {
    if (!isHostError(error, "not_found")) throw error;
    // The access is lost, which says nothing about the pull request.
    throw new TransientError("the repository could not be read");
  }
  return null;
}

/**
 * One look at a row in state `open`.
 *
 * Invariants:
 * - The pull request is read before the issue, and only the pull request ends
 *   the row. What cannot be read ends nothing: the error goes to the queue.
 * - The row is written first and the word follows. A job that dies between the
 *   two runs again and says it then; the effect ledger keeps it from repeating.
 * - Hail closes no issue and deletes no branch here.
 */
export async function followPull(
  scope: BuildScope,
  steps: FollowSteps,
  row: BuildItem,
): Promise<Followed> {
  if (row.pullNumber === null) throw new TypeError("an open build has no pull request");
  const finish = async (
    to: "done" | "stopped",
    code: string,
    sentence: string,
    patch: BuildItemPatch = {},
  ): Promise<Followed> => {
    const all = { reason: code, nextTryAt: null, unreadWaitAt: null, placeWaitAt: null, ...patch };
    if (!(await steps.move(row, to, all))) return null;
    await steps.tell(code);
    return { code, sentence };
  };
  const pull = await readPull(scope, row.pullNumber);
  if (pull === null) {
    // One answer is not enough to end a build and its split.
    const missing = row.unreadWaitAt ?? scope.now();
    const again = missing.getTime() + GONE_MS;
    if (scope.now().getTime() >= again)
      return finish("stopped", "build-pull-gone", "The pull request is not there any more.");
    const patch = { nextTryAt: new Date(again), unreadWaitAt: missing };
    if (!(await steps.move(row, "open", patch))) return null;
    return { code: "build-open", sentence: "The pull request was not found; it is asked again." };
  }
  if (pull.state === "closed")
    return finish("stopped", "build-pull-closed", "A person closed it.", closedPatch(scope));
  if (pull.state === "merged") {
    const { to, code, sentence, patch } = await mergedEnd(scope, row, pull);
    return finish(to, code, sentence, patch);
  }
  await sayForeign(scope, steps, pull);
  return goesOn(scope, steps, row);
}

/** Says it when somebody else changed the branch. A job of the pull request itself writes nothing without consent. */
async function sayForeign(scope: BuildScope, steps: FollowSteps, pull: PullRequest): Promise<void> {
  const { foreign, detail = "" } = await scope.deps.readConsent(pull.ref);
  // The head that was judged: another one may have arrived since `pull` was read.
  if (foreign !== undefined) await steps.changed(pull, { ...foreign, detail });
}

/**
 * The same for a build that has ended while its pull request is open: there a
 * person can still set the label, and has to hear why it does not count.
 */
export async function lookAtEnded(
  scope: BuildScope,
  steps: FollowSteps,
  row: BuildItem,
): Promise<void> {
  if (row.state !== "stopped" || row.pullNumber === null) return;
  const pull = await readPull(scope, row.pullNumber);
  if (pull?.state === "open") await sayForeign(scope, steps, pull);
}

/** What a merge means for the build, wherever it is seen: only one into the default branch is the end that was wanted. */
export async function mergedEnd(
  { host, repo }: BuildScope,
  row: BuildItem,
  pull: PullRequest,
): Promise<{
  readonly to: "done" | "stopped";
  readonly code: string;
  readonly sentence: string;
  readonly patch: BuildItemPatch;
}> {
  const pullState = "merged" as const;
  if (pull.baseBranch !== (await host.repo.defaultBranch(repo))) {
    const sentence = "It was merged elsewhere.";
    return { to: "stopped", code: "build-merged-elsewhere", sentence, patch: { pullState } };
  }
  const completion = row.resultFacts?.leftOut.length === 0 ? "full" : "partial";
  const sentence = "The pull request was merged.";
  return { to: "done", code: "build-merged", sentence, patch: { pullState, completion } };
}

/** The row of a closed pull request. `place_wait_at` says since when it is closed; it waits for no place. */
export const closedPatch = (scope: BuildScope): BuildItemPatch => ({
  ...{ pullState: "closed", placeWaitAt: scope.now(), nextTryAt: later(scope, REOPEN_LOOK_MS) },
});

/** When a row that {@link endedByClosing} is looked at again without an event; null: not any more. */
export function reopenLookAt(row: BuildItem, now: Date): Date | null {
  if (!endedByClosing(row) || row.placeWaitAt === null) return null;
  const open = now.getTime() - row.placeWaitAt.getTime() < REOPEN_FOR_MS;
  return open ? new Date(now.getTime() + REOPEN_LOOK_MS) : null;
}

/** The pull request is open. When the issue does not ask for it any more, a person hears once how to stop it. */
async function goesOn(scope: BuildScope, steps: FollowSteps, row: BuildItem): Promise<Followed> {
  const open = { code: "build-open", sentence: "The pull request is open." };
  const wait = async (from: BuildItem, at: Date, since: Date | null): Promise<Followed> =>
    (await steps.move(from, "open", { nextTryAt: at, unreadWaitAt: null, placeWaitAt: since }))
      ? open
      : null;
  const usual = later(scope, FOLLOW_MS);
  if (!(await withdrawn(scope, row))) return wait(row, usual, null);
  // `place_wait_at` is free here: nothing waits for a place once the pull request is open.
  const since = row.placeWaitAt ?? scope.now();
  const known = since.getTime() + GOES_ON_MS;
  if (scope.now().getTime() < known) return wait(row, new Date(known), since);
  await steps.tell(GOES_ON);
  const now = await scope.planning.items.get(scope.key);
  return now?.state === "open" ? wait(now, usual, since) : null;
}

/** Whether the issue is closed or lost its label. A part has none of its own. Unread is no. */
async function withdrawn({ host, repo, key, build }: BuildScope, row: BuildItem): Promise<boolean> {
  if (row.notices.some(({ reason, round }) => reason === GOES_ON && round === row.round))
    return false;
  let view;
  try {
    view = await host.issueSource?.read({ repo, number: key.issue }, { commentLimit: 1 });
  } catch (error) {
    if (isHostError(error)) return false;
    throw error;
  }
  if (view?.kind !== "issue") return false;
  const { state, labels } = view.issue;
  if (state === "closed") return true;
  const label = build.label.toLowerCase();
  return (
    row.parentIssue === null &&
    labels.known &&
    !labels.value.some((name) => name.toLowerCase() === label)
  );
}

/** Whether a row ended only because a person closed its pull request. */
export const endedByClosing = (row: BuildItem): boolean =>
  row.state === "stopped" && row.reason === "build-pull-closed" && row.pullNumber !== null;

/**
 * A look at a row that {@link endedByClosing}: a person may have opened the
 * pull request again. That is a clear act, so no new label is needed. A split
 * that ended because of it does not come back: its other parts were stopped.
 * @returns "no" when the row stays as it is and there is nothing to say.
 */
export async function reopenPull(
  scope: BuildScope,
  steps: FollowSteps,
  row: BuildItem,
): Promise<Followed | "no"> {
  if (row.pullNumber === null) return "no";
  const pull = await readPull(scope, row.pullNumber);
  if (pull === null || pull.state === "closed") return "no";
  // It was opened again and merged before anybody looked. The next look ends it by the usual rules.
  const merged = pull.state === "merged";
  if (!merged && (await splitEnded(scope, row))) {
    await steps.tell("build-pull-reopened");
    // That was the answer, so the regular look does not come again.
    const said = await scope.planning.items.get(scope.key);
    if (said === null) return null;
    if (said.nextTryAt !== null && !(await steps.move(said, said.state, { nextTryAt: null })))
      return null;
    return {
      code: "build-pull-reopened",
      sentence: "Its split has ended, so Hail does not go on.",
    };
  }
  const patch = {
    ...{ reason: "build-open", pullState: "open" as const, nextTryAt: later(scope, FOLLOW_MS) },
    ...{ unreadWaitAt: null, placeWaitAt: null },
  };
  // Consent stands only from here on, so the event of the reopening may have found none.
  const next = merged ? null : firstJob(scope, pull);
  if (!(await steps.goOn(row, patch, next)) || merged) return null;
  return { code: "build-open", sentence: "The pull request was opened again." };
}

async function splitEnded({ planning, key }: BuildScope, row: BuildItem): Promise<boolean> {
  if (row.parentIssue === null) return false;
  const parent = await planning.items.get({ ...key, issue: row.parentIssue });
  if (parent?.state !== "split") return true;
  return (await planning.items.list(key)).some(
    (other) =>
      other.parentIssue === row.parentIssue &&
      (other.part ?? 0) > (row.part ?? 0) &&
      other.state === "stopped",
  );
}

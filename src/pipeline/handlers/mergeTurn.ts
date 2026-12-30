import type { Logger, NewJob } from "../../core/types.js";
import { isHostError, prRefFromThreadKey } from "../../forge/types.js";
import type { ChangedFile, PullRequest } from "../../forge/types.js";
import { writeModeOf } from "../../forge/writeGuard.js";
import type { GateDecision } from "../gate/evaluate.js";
import type { LineEntry, MergeLineStore } from "../ordering/line.js";
import { holds, lineMove, occupiedPaths, overlaps } from "../ordering/turn.js";
import type { MergeOrder } from "../ordering/turn.js";
import type { Blocker, Readable } from "../types.js";

import { UPDATE_ENDED_EFFECT } from "./common.js";
import type { Scope } from "./common.js";
import { isDone } from "./effect.js";
import { attempt } from "./gateFacts.js";
import type { GateAdvisory, GateDeps, GateSetup } from "./gateFacts.js";
import { stepJob } from "./stages.js";

/** Reason of the wait for a turn. Part of the log and metric contract. */
export const TURN_REASON = "merge-turn";

/** Reason of the wait that a person asked for on the website. Part of the same contract. */
export const NOT_NOW_REASON = "not-now";

/** The order wakes it when it changes. This is only the net under that. */
const NOT_NOW_LOOK_MS = 12 * 60 * 60_000;

/** Reason of the one comment on a pull request that lost its turn. */
export const SKIPPED_REASON = "merge-turn-over";

/** Ends the key of a look because the one in front changed, so that a later look already queued cannot hold it back. */
const TURN_LOOK = ":turn";

/** How soon to look again when the code host failed for the moment. */
const FAULT_LOOK_MS = 5 * 60_000;

/** What the gate knows when it asks for a turn. */
export interface TurnRequest {
  readonly threadKey: string;
  readonly scope: Scope;
  readonly pull: PullRequest;
  /** The changed files as the gate read them; not ok when no rule asked for them. */
  readonly files: Readable<readonly ChangedFile[]>;
  readonly setup: GateSetup;
  readonly log: Logger;
}

/** A gate decision, and the pull requests to look at again because of it. */
export interface Turn {
  readonly decision: GateDecision;
  readonly wake: readonly NewJob[];
}

/** The gate's look at one whose place in the line may have changed. */
export const lookNow = (threadKey: string, head: string): NewJob => {
  const job = stepJob("run.merge", threadKey, head);
  return { ...job, dedupeKey: `${job.dedupeKey}${TURN_LOOK}` };
};

/** A gate job for each pull request that waits for this one, which left the line or changed. */
export async function wakeBehind(line: MergeLineStore, threadKey: string): Promise<NewJob[]> {
  return (await line.behind(threadKey)).map((other) => lookNow(other.threadKey, other.head));
}

/**
 * Takes a pull request out of the line and wakes those behind it. Called
 * wherever one stops being on its way to the merge: merged, closed, switched
 * off, on hold, or stopped with a notice.
 *
 * The place is gone at once, the jobs are stored with the caller's ending. So
 * they are named also when the place was gone already: a job that ended in
 * between comes back, and nobody else would wake them. They are jobs of other
 * pull requests and never carry this one.
 */
export async function leaveLine(
  { mergeStep: { mergeLine: line } }: { readonly mergeStep: Pick<GateDeps, "mergeLine"> },
  threadKey: string,
): Promise<NewJob[]> {
  if (line === undefined) return [];
  await line.leave(threadKey);
  return wakeBehind(line, threadKey);
}

const unreadable = (log: Logger, error: unknown): void => {
  log.event("merge-line.unreadable.warn", { error: error instanceof Error ? error.name : "error" });
};

/** What to tell a pull request that was skipped because it held the others back for too long, or null. */
export async function skippedNote(
  { mergeLine: line }: Pick<GateDeps, "mergeLine">,
  { threadKey, setup, pull, log }: Pick<TurnRequest, "threadKey" | "setup" | "pull" | "log">,
): Promise<GateAdvisory | null> {
  if (line === undefined || setup.order === undefined) return null;
  try {
    const turn = await line.skipped(threadKey);
    if (turn === null) return null;
    return {
      ...{ reason: SKIPPED_REASON, head: pull.headSha, once: turn },
      what: "The next pull request goes first.",
      why: "This one was first in line to merge and others waited for it. It was not merged in the time one may take, so they go ahead.",
      actions: ["Nothing has to be done. It joins the line again at the end when it is ready."],
    };
  } catch (error) {
    unreadable(log, error);
    return null;
  }
}

/**
 * Applies the merge order to a gate decision: a pull request that is about to
 * merge or to be brought up to date waits while an overlapping one that was
 * ready earlier is on its way.
 *
 * Invariants:
 * - It only ever turns a step into a wait. It never permits anything the
 *   gate did not, and the checks before the merge do not depend on it.
 * - What a person marked "not now" is neither merged nor brought up to date,
 *   in every mode. Whether it is marked has to be readable: the job is tried
 *   again when it is not.
 * - Everybody waits only for somebody before it, and all look again when a
 *   person changes the order. So there is no circle that lasts, and each looks
 *   again by itself when that one's time is over.
 * - The one in front is believed only after a fresh look ({@link lookAt}).
 *   When its time is over it is skipped, and the next one holds the rest.
 * - It is an order, not a safety rule: when the line cannot be read, the
 *   step goes ahead, with a log event. A fault of the code host that passes
 *   is no such case: it waits, looks again soon, and no longer than it would
 *   have waited for the one in front anyway.
 * - An update or a conflict that ended in a notice at this commit takes the
 *   pull request out, although the gate still names the step: a new commit, or
 *   a person who asks for a retry, lets it join again.
 * - Alone in the line it asks the code host nothing.
 * - Live mode and `direct` merges only: a merge queue has an order of its
 *   own, and in the other modes Hail merges nothing.
 */
export async function inTurn(
  deps: GateDeps,
  request: TurnRequest,
  decision: GateDecision,
): Promise<Turn> {
  const { setup, scope, threadKey, pull, log } = request;
  const { mergeLine: line } = deps;
  const { order } = setup;
  const applies = setup.merge.mode === "direct" && writeModeOf(scope.host, scope.repo) === "live";
  const wake: NewJob[] = [];
  const goesOn =
    decision.kind === "merge" || (decision.kind === "route" && lineMove(decision) === "turn");
  if (line !== undefined && goesOn && (await line.notNow(threadKey))) {
    const until = new Date(deps.clock.now().getTime() + NOT_NOW_LOOK_MS);
    const message = "A person said that this one is not to be merged now.";
    return {
      decision: waitFor(NOT_NOW_REASON, message, until),
      wake: await leaveLine({ mergeStep: deps }, threadKey),
    };
  }
  if (line === undefined || order === undefined || order.order === "off" || !applies) {
    return { decision, wake };
  }
  try {
    let move = lineMove(decision);
    if (move === "turn" && decision.kind === "route") {
      const { headSha: head } = pull;
      const ended = { threadKey, kind: UPDATE_ENDED_EFFECT, key: head, head };
      if (await isDone(deps, scope, ended)) move = "leave";
    }
    if (move === "keep") return { decision, wake };
    if (move === "leave") {
      wake.push(...(await leaveLine({ mergeStep: deps }, threadKey)));
      return { decision, wake };
    }
    let paths = occupiedPaths(request.files);
    let fault = false;
    const { baseBranch: base, headSha: head } = pull;
    const earlier = await line.join(threadKey, { base, head, paths });
    if (earlier.length > 0 && paths === null && order.order === "overlap") {
      const own = await orFault(log, () => attempt(() => scope.host.prs.files(pull.ref)));
      fault = own === FAULT;
      paths = own === FAULT ? null : occupiedPaths(own);
    }
    for (const entry of earlier) {
      const seen = await orFault(log, () => lookAt(deps, request, order, paths, entry));
      const front = seen === FAULT ? unseen(deps, entry) : seen;
      if (front.kind === "no-overlap") continue;
      if (front.kind === "gone" || !holds(entry, order)) {
        // One that waits itself and did not ask again held nobody up: it is only cleared away.
        const skipped = front.kind === "in-front" && !entry.waits;
        if (await line.drop(threadKey, entry, skipped)) {
          log.event("merge-line.dropped", { number: front.number, skipped });
          wake.push(...(await wakeBehind(line, entry.threadKey)));
          if (skipped) wake.push(lookNow(entry.threadKey, front.head));
        }
        continue;
      }
      const { number, shared } = front;
      const behind = { threadKey: entry.threadKey, number, shared, paths };
      // False: it left while this was looking, and nobody would wake this one.
      if (!(await line.wait(threadKey, behind))) continue;
      log.event("merge-line.waiting", { front: number, shared });
      // When its place stops counting ({@link holds}), so that the hours of a row do not add up.
      const left = (entry.waits ? 2 : 1) * order.maxWaitMs - entry.heldForMs;
      const wait = fault || seen === FAULT ? Math.min(left, FAULT_LOOK_MS) : left;
      return { decision: turnWait(new Date(deps.clock.now().getTime() + wait)), wake };
    }
  } catch (error) {
    unreadable(log, error);
  }
  return { decision, wake };
}

type Front =
  | { readonly kind: "no-overlap" }
  | { readonly kind: "gone"; readonly number: number | null }
  | {
      readonly kind: "in-front";
      readonly number: number;
      /** Whether both are known to change the same file. */
      readonly shared: boolean;
      readonly head: string;
    };

/** The answer of {@link orFault} when the code host failed for the moment. */
const FAULT = "fault";

/** What `read` gives, or {@link FAULT}, with a log event, when the code host failed for the moment. */
async function orFault<T>(log: Logger, read: () => Promise<T>): Promise<T | typeof FAULT> {
  try {
    return await read();
  } catch (error) {
    if (!isHostError(error, "transient")) throw error;
    unreadable(log, error);
    return FAULT;
  }
}

/** One in front that could not be looked at just now: what the line says of it holds until the next look. */
function unseen(deps: GateDeps, { threadKey, head }: LineEntry): Front {
  const ref = prRefFromThreadKey(threadKey, deps.forges.defaultForgeId);
  if (ref === null) return { kind: "gone", number: null };
  return { kind: "in-front", number: ref.number, shared: false, head };
}

/**
 * A fresh look at a pull request that was ready earlier, because a place is
 * only a note and outlives a crash. `gone`: not opted in, on hold, not open
 * or on another base branch. What cannot be read counts as in front, because
 * the wait is bounded.
 *
 * @throws {HostError} `transient`, when the code host failed for the moment
 */
async function lookAt(
  deps: GateDeps,
  { scope, pull }: TurnRequest,
  { order, ignores }: MergeOrder,
  mine: readonly string[] | null,
  entry: LineEntry,
): Promise<Front> {
  const ref = prRefFromThreadKey(entry.threadKey, deps.forges.defaultForgeId);
  if (ref === null) return { kind: "gone", number: null };
  const gone = { kind: "gone", number: ref.number } as const;
  if ((await deps.optIns.get(entry.threadKey)) === null) return gone;
  if ((await deps.holds.active(entry.threadKey)).length > 0) return gone;
  const { prs } = scope.host;
  const read = async () => occupiedPaths(await attempt(() => prs.files(ref)));
  let theirs = order === "overlap" && mine !== null ? (entry.paths ?? (await read())) : null;
  if (order === "overlap" && !overlaps(mine, theirs, ignores)) return { kind: "no-overlap" };
  const other = await attempt(() => prs.get(ref));
  if (!other.ok)
    return { ...{ kind: "in-front", number: ref.number }, shared: false, head: entry.head };
  const { state, baseBranch, headSha: head } = other.value;
  if (state !== "open" || baseBranch !== pull.baseBranch) return gone;
  if (theirs !== null && entry.paths !== null && head !== entry.head) {
    // Its files were noted at another commit.
    theirs = await read();
    if (!overlaps(mine, theirs, ignores)) return { kind: "no-overlap" };
  }
  return { ...{ kind: "in-front", number: ref.number }, shared: theirs !== null, head };
}

/** A park and not a `wait`: the one in front wakes it, so it need not ask every few minutes. */
const turnWait = (expiresAt: Date): GateDecision =>
  waitFor(TURN_REASON, "Another pull request for the same base branch goes first.", expiresAt);

function waitFor(reason: string, message: string, expiresAt: Date): GateDecision {
  const blocker: Blocker = {
    ...{ predicate: "merge-line", reason, stop: "park", expiresAt },
    message,
  };
  return { kind: "park", blocker, blockers: [blocker], notice: false };
}

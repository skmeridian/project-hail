import type { Logger } from "../../core/types.js";
import { prRefFromThreadKey } from "../../forge/types.js";
import type { ChangedFile, CodeHost, PullRequest } from "../../forge/types.js";
import type { GateDecision } from "../gate/evaluate.js";
import type { Blocker, Readable } from "../types.js";

import { aheadOf, hotPathOf, lineMove, occupiedPaths } from "./turn.js";
import type { LineEntry, MergeLinePolicy } from "./turn.js";

/** Where a pull request stands after {@link MergeLineStore.join}. */
export interface LinePlace {
  readonly joined: boolean;
  readonly earlier: readonly LineEntry[];
}

/** The pull requests that are ready to merge, per repository and base branch. */
export interface MergeLineStore {
  /**
   * Puts a pull request in the line, or updates its paths there. `earlier`
   * are the ones that became ready before it, oldest first; `joined` is true
   * when it was not in the line before.
   *
   * Atomic per line: of two that join at the same time, exactly one sees the
   * other. A place is kept until `leave` or a change of the base branch.
   */
  join(threadKey: string, base: string, paths: readonly string[] | null): Promise<LinePlace>;
  /** Harmless when it is not in the line. */
  leave(threadKey: string): Promise<void>;
}

/** The merge line of one repository, as the gate uses it. */
export interface MergeLine {
  readonly store: MergeLineStore;
  readonly policy: MergeLinePolicy;
}

/** What the gate knows when it asks for its turn. */
export interface TurnRequest {
  readonly threadKey: string;
  readonly host: CodeHost;
  readonly pull: PullRequest;
  readonly files: Readable<readonly ChangedFile[]>;
  readonly now: Date;
  readonly log: Logger;
}

/** Reason of the wait for a turn. Part of the log and metric contract. */
export const TURN_REASON = "merge-turn";

/**
 * Applies the merge line to a gate decision: a pull request that is about to
 * merge or to be brought up to date waits while an overlapping one that was
 * ready earlier is still open. Every other decision is returned unchanged.
 *
 * Invariants:
 * - It only ever turns a step into a wait. It never permits anything the
 *   gate did not, and the check at the merge point does not depend on it.
 * - The wait's expiry comes from when the other one became ready, which is
 *   stored, so evaluating again never moves it; past it the step goes ahead.
 * - It is an order, not a safety rule: when the line cannot be read, the
 *   step goes ahead, with a log event.
 * - Only pull requests of the same repository and base branch are compared.
 */
export async function inMergeLine(
  line: MergeLine | undefined,
  request: TurnRequest,
  decision: GateDecision,
): Promise<GateDecision> {
  if (line === undefined || line.policy.order === "off") return decision;
  const { threadKey, pull, log } = request;
  const move = lineMove(decision);
  if (move === "keep") return decision;
  try {
    if (move === "leave") {
      await line.store.leave(threadKey);
      return decision;
    }
    const paths = occupiedPaths(request.files);
    const { joined, earlier } = await line.store.join(threadKey, pull.baseBranch, paths);
    const ahead = aheadOf(paths, earlier, line.policy);
    // Said once per pull request, when it joins: nobody can get ahead of it later.
    const hot = joined && paths !== null ? hotPathOf(paths, ahead, line.policy) : null;
    if (hot !== null) log.event("merge-line.shared-path.warn", { ...hot });
    for (const entry of ahead) {
      if (await isGone(request, entry)) {
        await line.store.leave(entry.threadKey);
        continue;
      }
      log.event("merge-line.waiting", { behind: entry.threadKey, files_known: paths !== null });
      const left = line.policy.maxWaitMs - entry.readyForMs;
      return turnWait(new Date(request.now.getTime() + left));
    }
  } catch (error) {
    log.event("merge-line.unreadable", { error: error instanceof Error ? error.name : "error" });
  }
  return decision;
}

/**
 * True when the pull request ahead was merged, closed or moved to another
 * base branch, whoever did it. A failed read is "still there": the wait is
 * bounded anyway.
 */
async function isGone(request: TurnRequest, entry: LineEntry): Promise<boolean> {
  const ref = prRefFromThreadKey(entry.threadKey, request.pull.ref.repo.forgeId);
  if (ref === null) return true;
  try {
    const other = await request.host.prs.get(ref);
    return other.state !== "open" || other.baseBranch !== request.pull.baseBranch;
  } catch {
    return false;
  }
}

function turnWait(expiresAt: Date): GateDecision {
  const blocker: Blocker = {
    predicate: "merge-line",
    reason: TURN_REASON,
    message: "Another pull request for the same base branch was ready first.",
    stop: "wait",
    expiresAt,
  };
  return { kind: "wait", blocker, blockers: [blocker], notice: false };
}

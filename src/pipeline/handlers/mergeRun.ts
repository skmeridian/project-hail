import { FOLLOWS_QUEUE } from "../../core/killSwitch.js";
import type { HandlerContext, JsonObject, NewJob } from "../../core/types.js";
import type { MergeMode } from "../merge/types.js";
import { buildNotice } from "../notices.js";
import type { Notice } from "../types.js";

import { stopJob } from "./common.js";
import type { Scope } from "./common.js";
import { executeJob } from "./gate.js";
import type { GateDeps, GateSetup } from "./gateFacts.js";
import { MERGE_EFFECT } from "./mergeIo.js";
import { stepJob } from "./stages.js";
import type { StageOutcome } from "./stageKit.js";

/** How soon an unconfirmed merge or a gate job handed back is looked at again. */
export const RECHECK_MS = 60_000;
/** How soon a merge-queue entry is looked at again. */
export const QUEUE_POLL_MS = 5 * 60_000;

/** What is known of a merge job before any fact is read. */
export type MergeJob = Pick<MergeRun, "deps" | "ctx" | "scope" | "threadKey" | "head">;

/** What a notice about a merge is built from. */
export type Telling = MergeJob & { readonly setup: Pick<GateSetup, "notice"> };

/** One run of the merge executor: the job, the repository's gate, and the head the gate passed. */
export interface MergeRun {
  readonly deps: GateDeps;
  readonly ctx: HandlerContext;
  readonly scope: Scope;
  readonly setup: GateSetup;
  readonly threadKey: string;
  readonly head: string;
  /**
   * The ledger key this job reads and writes for the merge of the head.
   *
   * It is the live key (`liveKeyOf`): the plain head key, or `<head>:live`
   * once a held-back row occupies the plain one. The single exception is a
   * job in shadow mode without an open attempt under the live key, which uses
   * the plain head key. The two differ only when a held-back row stands at
   * the plain key, and such a job then ends without a call. So every call,
   * planned in shadow or live, is on record under the live key, and an
   * attempt with an unknown outcome is found by a job in either mode.
   */
  readonly rowKey: string;
}

/** How far the merge of a head got, stored in the effect's detail. */
export type MergeState = "merged" | "requested" | "other-head" | "evicted";

/** Confirms the merge effect with what became of it. Only called after a read of the forge established it. */
export function storeMergeState(
  run: MergeRun,
  mode: MergeMode,
  state: MergeState,
  extra: JsonObject = {},
): Promise<void> {
  const { deps, threadKey, rowKey } = run;
  return deps.effects.confirm(threadKey, MERGE_EFFECT, rowKey, { ...extra, mode, state });
}

/** The same merge job again, after `ms`. */
export function later(run: MergeJob, ms: number): NewJob {
  return {
    ...executeJob(run.threadKey, run.head),
    availableAt: new Date(run.deps.clock.now().getTime() + ms),
  };
}

/** The job that looks after `ms` at Hail's merge-queue entry of `head`. The kill switch wakes it. */
export function followQueue(
  deps: Pick<GateDeps, "clock">,
  threadKey: string,
  head: string,
  ms: number,
): NewJob {
  const job = executeJob(threadKey, head);
  return {
    ...job,
    payload: { ...job.payload, waitsFor: FOLLOWS_QUEUE },
    availableAt: new Date(deps.clock.now().getTime() + ms),
  };
}

/** A finished job with its follow-ups. */
export function ended(
  reason: string,
  summary: string,
  followUps: readonly NewJob[] = [],
): StageOutcome {
  return { kind: "done", reason, summary, followUps };
}

/** A notice in the words of the repository's notice templates. */
export function noticeOf(run: Telling, notice: Notice): Notice {
  return run.setup.notice?.(notice) ?? notice;
}

/** The one notice job of a built notice, through the repository's notice templates. */
export function tellNotice(run: Telling, notice: Notice): NewJob {
  return stopJob(noticeOf(run, notice));
}

/** The notice of a stop, in host wording. */
export function stopNotice(
  run: Telling,
  reason: string,
  why: string,
  actions: readonly string[],
): Notice {
  const { threadKey, head } = run;
  const what = "The pull request was not merged by Hail.";
  const about = { threadKey, head, reason, what, why, actions: [...actions] };
  return buildNotice({ kind: "gate-blocked", ...about });
}

/** The one notice job of a stop, in host wording. */
export function tell(
  run: Telling,
  reason: string,
  why: string,
  actions: readonly string[],
): NewJob {
  return tellNotice(run, stopNotice(run, reason, why, actions));
}

/** Hands `head` back to the gate, which decides again on fresh facts. */
export function replan(run: MergeJob, head: string, reason: string, afterMs = 0): StageOutcome {
  const job = stepJob("run.merge", run.threadKey, head);
  const at = new Date(run.deps.clock.now().getTime() + afterMs);
  const next = afterMs > 0 ? { ...job, availableAt: at } : job;
  return ended(reason, "the gate decides again", [next]);
}

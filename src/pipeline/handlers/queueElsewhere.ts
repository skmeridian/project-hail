/**
 * A pull request another program's merge queue threw out, in manual mode.
 *
 * Hail reviews and fixes. The other program merges on Hail's clear check, and
 * its heavy tests run only on the commit the queue built, so the pull request's
 * own checks stay green. This asks whose failure that was, and hands this
 * pull request's failure to the fixer.
 *
 * Invariants:
 * - Only a removal of an open pull request, still at this head, not in the
 *   queue, and later than Hail first saw this head, counts. Each removal is
 *   handled once (`queue-removal-handled`, key `<head>:<removal.at>`).
 * - A failure row at this head keeps the clear check pending: while the fixer
 *   works, and after a person was told, until a new commit or a trusted retry
 *   (`settleQueueFailure`). A failure that is not this pull request's has none.
 * - The failure row is recorded before the fixer is queued. A retry after a
 *   crash queues the fixer again and does not count a second round.
 * - A conflict, a merge and a removal by hand are not handled here. A failure
 *   outside the code, or one that already failed on the parent commit, is left
 *   to the other program: no fixer and no notice. What cannot be told asks a
 *   person once.
 * - Shadow mode writes nothing. Consent, holds, the kill switch and the head
 *   are read again before a row or a notice is written. A wait for checks that
 *   are still running writes nothing.
 */
import { KILL_SWITCH_REASON } from "../../core/killSwitch.js";
import { RateLimitedError, TransientError } from "../../core/types.js";
import type { JsonObject } from "../../core/types.js";
import { isHostError } from "../../forge/types.js";
import type { QueueRemoval, Sha } from "../../forge/types.js";
import { writeModeOf } from "../../forge/writeGuard.js";
import type { MergePlan } from "../merge/types.js";
import { noticeKey, tagHint } from "../notices.js";
import type { Notice } from "../types.js";

import { NOTICE_EFFECT, ownership, ownershipLost } from "./common.js";
import type { Scope } from "./common.js";
import type { HandlerDeps } from "./deps.js";
import { isDone, liveKeyOf, rowInMode, standingRow } from "./effect.js";
import type { FailingCheck } from "./fixPorts.js";
import type { QueueCheckView } from "./gateFacts.js";
import { holdsInForce } from "./holds.js";
import { ended, later, noticeOf, replan, stopNotice, tell } from "./mergeRun.js";
import type { MergeRun } from "./mergeRun.js";
import { readFailed } from "./queueEviction.js";
import type { QueueFailure } from "./queueEviction.js";
import {
  MAX_ROUNDS,
  REPEATED,
  UNCLEAR,
  UNFIXED,
  attribute,
  checksDetail,
  failureDetail,
  repoPath,
} from "./queueElsewhereDecide.js";
import type { FailureDetail, Judgement, PersonReason } from "./queueElsewhereDecide.js";
import { lookAtClearNow } from "./reviewCheck.js";
import { stepJob } from "./stages.js";
import { consentStop, headSince } from "./stageKit.js";
import type { StageOutcome } from "./stageKit.js";

/** One removal of this head was decided. Key `<head>:<removal.at>`. */
export const QUEUE_REMOVAL_HANDLED_EFFECT = "queue-removal-handled";
/** The failed checks of the queue's commit for this head. Key: the head. */
export const QUEUE_FAILURE_ELSEWHERE_EFFECT = "queue-failure-elsewhere";

/** How often Hail looks again while the queue's checks are still running. */
const LOOK_MS = 10 * 60_000;
/** After this, a check that is still running is decided from what has finished. */
const DECIDE_MS = 30 * 60_000;

const UNCLEAR_WHY =
  "The merge queue removed the pull request, and Hail could not tell why, or whether this change caused it.";
const REPEATED_WHY =
  "The merge queue removed the pull request again because a check failed. The fixer tried twice at this commit and changed nothing.";
const UNFIXED_WHY =
  "The merge queue removed the pull request because a check failed. The fixer's round ended without a change.";
const WHY = { [UNCLEAR]: UNCLEAR_WHY, [REPEATED]: REPEATED_WHY, [UNFIXED]: UNFIXED_WHY };
const LOOK = "Look at the failure on the merge queue, and push a fix if this change caused it.";

/** The fields of a merge run the row helpers use. A fix job has the same ones. */
interface Bound {
  readonly deps: HandlerDeps;
  readonly scope: Scope;
  readonly threadKey: string;
  readonly head: string;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function retryable(error: unknown, signal: AbortSignal): boolean {
  signal.throwIfAborted();
  if (error instanceof TransientError || error instanceof RateLimitedError) return true;
  return isHostError(error, "rate_limited") || isHostError(error, "transient");
}

/** A removal that counts now, or null. Reads only. A failed read is retried. */
async function qualifyingRemoval(run: MergeRun): Promise<QueueRemoval | null> {
  const { deps, scope, threadKey, head, ctx } = run;
  const queue = scope.host.mergeQueue;
  if (queue?.lastRemoval === undefined) return null;
  let removal: QueueRemoval | null;
  try {
    removal = await queue.lastRemoval(scope.pr);
  } catch (error) {
    if (retryable(error, ctx.signal)) throw error;
    throw new TransientError("the merge queue's removal could not be read");
  }
  if (removal === null || Number.isNaN(Date.parse(removal.at))) return null;
  const pull = await scope.host.prs.get(scope.pr);
  // Still queued: this removal has not let it go. Leave it unmarked, so a later one counts.
  if (pull.state !== "open" || pull.headSha !== head || pull.inMergeQueue !== false) return null;
  const seen = await headSince(deps, scope, threadKey, head);
  return Date.parse(removal.at) > seen.getTime() ? removal : null;
}

async function failureRow(run: Bound): Promise<FailureDetail | null> {
  const { deps, scope, threadKey, head } = run;
  const row = await standingRow(deps, scope, {
    threadKey,
    kind: QUEUE_FAILURE_ELSEWHERE_EFFECT,
    key: head,
    head,
  });
  return row?.state === "confirmed" ? failureDetail(row.detail) : null;
}

async function putRow(run: Bound, kind: string, key: string, detail: JsonObject): Promise<void> {
  const { deps, threadKey, head } = run;
  const effectKey = await liveKeyOf(deps, { threadKey, kind, key, head });
  // Reserve binds the head, so a trusted retry can clear it. Confirm replaces the detail.
  await deps.effects.reserve(threadKey, kind, effectKey, head);
  await deps.effects.confirm(threadKey, kind, effectKey, detail);
}

/** Consent, holds and the kill switch, read again. Null: a write may go out. */
async function withheld(run: MergeRun, base: string): Promise<StageOutcome | null> {
  const { deps, ctx, scope, threadKey, head } = run;
  const grant = await ownership(deps, scope.repo);
  if (!grant.allowed || grant.epoch !== scope.epoch) throw ownershipLost();
  let stopped: boolean;
  try {
    stopped = await deps.facts.killSwitch();
  } catch (error) {
    if (retryable(error, ctx.signal)) throw error;
    throw new TransientError("the kill switch could not be read");
  }
  if (stopped) return replan(run, head, KILL_SWITCH_REASON);
  const consent = await consentStop(deps, ctx, "merge.skipped", scope.pr);
  if (consent !== null) return consent;
  const pull = await scope.host.prs.get(scope.pr);
  if (pull.headSha !== head) return replan(run, head, "head-moved");
  if (pull.baseBranch !== base) return replan(run, head, "base-changed");
  const comments = await scope.host.comments.list({ kind: "pr", ...scope.pr });
  const holds = await holdsInForce(deps, scope, threadKey, pull, Promise.resolve(comments));
  if (holds.byCommand.length + holds.inBody.length > 0) return replan(run, head, "hold");
  return null;
}

function words(run: MergeRun, reason: PersonReason): { why: string; actions: readonly string[] } {
  const retry = tagHint(run.scope.settings.tags.retry);
  const again = `If this commit is fine, comment ${retry}. Until then the check for the other merger stays pending.`;
  return { why: WHY[reason], actions: [LOOK, again] };
}

function personNotice(run: MergeRun, reason: PersonReason): Notice {
  const { why, actions } = words(run, reason);
  return noticeOf(run, stopNotice(run, reason, why, actions));
}

function tellPerson(run: MergeRun, reason: PersonReason): StageOutcome {
  const { why, actions } = words(run, reason);
  return ended(reason, "a person is told about the merge queue", [
    tell(run, reason, why, actions),
    ...lookAtClearNow(run.scope.settings, run.threadKey, reason),
  ]);
}

async function noticeStanding(run: MergeRun, reason: PersonReason): Promise<boolean> {
  const { deps, scope, threadKey, head } = run;
  const notice = personNotice(run, reason);
  const key = { threadKey, kind: NOTICE_EFFECT, key: noticeKey(notice), head };
  if (await isDone(deps, scope, key)) return true;
  const jobs = await deps.jobs.list({
    threadKey,
    kinds: ["run.notice"],
    states: ["queued", "claimed"],
  });
  return jobs.some((job) => job.payload["reason"] === reason && job.payload["headSha"] === head);
}

async function fixerPending(run: MergeRun): Promise<boolean> {
  const jobs = await run.deps.jobs.list({
    threadKey: run.threadKey,
    kinds: ["run.fixer"],
    states: ["queued", "claimed"],
  });
  return jobs.some(
    (job) => job.payload["source"] === "queue" && job.payload["headSha"] === run.head,
  );
}

function fixerOutcome(run: MergeRun): StageOutcome {
  const { scope, threadKey, head } = run;
  const job = stepJob("run.fixer", threadKey, head);
  return ended("queue-failure-elsewhere", "a check failed on the merge queue's commit", [
    { ...job, payload: { ...job.payload, source: "queue" } },
    ...lookAtClearNow(scope.settings, threadKey, "queue-failure"),
  ]);
}

async function parentChecks(
  run: MergeRun,
  batchSha: Sha,
  base: string,
): Promise<"unread" | readonly QueueCheckView[]> {
  const { scope, deps, ctx } = run;
  const graph = scope.host.graph;
  if (graph === undefined || deps.facts.queueChecks === undefined) return "unread";
  try {
    const parent = (await graph.commit(scope.repo, batchSha)).parents[0];
    if (parent === undefined) return "unread";
    const found = await deps.facts.queueChecks(scope.repo, parent, base);
    // No per-check states: a required-only failure list cannot show a pass.
    return found.checks ?? "unread";
  } catch (error) {
    if (retryable(error, ctx.signal)) throw error;
    return "unread";
  }
}

async function changedPaths(run: MergeRun): Promise<ReadonlySet<string>> {
  try {
    const files = await run.scope.host.prs.files(run.scope.pr);
    return new Set(files.map((file) => repoPath(file.path)));
  } catch (error) {
    if (retryable(error, run.ctx.signal)) throw error;
    throw new TransientError("the changed files could not be read");
  }
}

function waitMs(run: MergeRun, removal: QueueRemoval): number {
  const left = Date.parse(removal.at) + DECIDE_MS - run.deps.clock.now().getTime();
  return Math.min(LOOK_MS, Math.max(left, 1));
}

/** What this removal asks for, from reads alone. */
async function judge(run: MergeRun, removal: QueueRemoval, base: string): Promise<Judgement> {
  const { reason, batchSha } = removal;
  if (reason === "merged" || reason === "manual" || reason === "conflict") {
    return { kind: "skip", why: reason };
  }
  if (reason !== "checks-failed" || batchSha === undefined)
    return { kind: "notice", reason: UNCLEAR };
  const expired = run.deps.clock.now().getTime() >= Date.parse(removal.at) + DECIDE_MS;
  let read: { failed: readonly QueueFailure[]; running: boolean } | null;
  try {
    read = await readFailed(run, batchSha);
  } catch (error) {
    if (retryable(error, run.ctx.signal)) throw error;
    return { kind: "notice", reason: UNCLEAR };
  }
  if (read === null) return { kind: "notice", reason: UNCLEAR };
  if (read.running && !expired) return { kind: "wait", ms: waitMs(run, removal) };
  const changed = await changedPaths(run);
  const needsParent = read.failed.some((check) => {
    const file = check.line?.file;
    return !check.outsideCode && (file === undefined || !changed.has(repoPath(file)));
  });
  const parent = needsParent ? await parentChecks(run, batchSha, base) : [];
  const blamed = attribute(read.failed, changed, parent, expired);
  if (blamed.kind === "wait") return { kind: "wait", ms: waitMs(run, removal) };
  if (blamed.kind !== "ours") return blamed;
  const row = await failureRow(run);
  if (row !== null && row.removalAt === removal.at) {
    return { kind: "fix", rounds: row.rounds, checks: blamed.checks };
  }
  if (row !== null && row.rounds >= MAX_ROUNDS) return { kind: "notice", reason: REPEATED };
  return { kind: "fix", rounds: (row?.rounds ?? 0) + 1, checks: blamed.checks };
}

async function markHandled(
  run: MergeRun,
  removal: QueueRemoval,
  decision: string,
  reason?: string,
): Promise<void> {
  await putRow(run, QUEUE_REMOVAL_HANDLED_EFFECT, `${run.head}:${removal.at}`, {
    decision,
    ...(reason === undefined ? {} : { reason }),
  });
}

/** Carries a judgement out. The failure row is written before the handled mark. */
async function carryOut(
  run: MergeRun,
  removal: QueueRemoval,
  judgement: Judgement,
): Promise<StageOutcome | null> {
  const { ctx, head } = run;
  if (judgement.kind === "wait") {
    ctx.log.event("merge.queue-elsewhere", { head, decision: "wait" });
    return ended("queue-removal-pending", "checks on the merge queue's commit have not finished", [
      later(run, judgement.ms),
    ]);
  }
  if (judgement.kind === "skip") {
    await markHandled(run, removal, "skip");
    ctx.log.event("merge.queue-elsewhere", { head, decision: "skip", why: judgement.why });
    return null;
  }
  if (judgement.kind === "notice") {
    const row = await failureRow(run);
    await putRow(run, QUEUE_FAILURE_ELSEWHERE_EFFECT, head, {
      ...{ batchSha: removal.batchSha ?? "", removalAt: removal.at, rounds: row?.rounds ?? 0 },
      ...{ tried: true, told: true },
      checks: checksDetail(judgement.reason === UNCLEAR ? [] : (row?.checks ?? [])),
    });
    await markHandled(run, removal, "notice", judgement.reason);
    ctx.log.event("merge.queue-elsewhere", { head, decision: "notice", why: judgement.reason });
    return tellPerson(run, judgement.reason);
  }
  await putRow(run, QUEUE_FAILURE_ELSEWHERE_EFFECT, head, {
    batchSha: removal.batchSha ?? "",
    removalAt: removal.at,
    rounds: judgement.rounds,
    ...{ tried: false, told: false },
    checks: checksDetail(judgement.checks),
  });
  await markHandled(run, removal, "fix");
  ctx.log.event("merge.queue-elsewhere", { head, decision: "fix", rounds: judgement.rounds });
  return fixerOutcome(run);
}

/**
 * Acts on another program's removal, or returns null to mark the pull request
 * ready as before. Called after the last look and before the ready comment.
 * Only where Hail publishes the clear check: without it no other program waits for Hail.
 */
export async function onQueueRemoval(run: MergeRun, plan: MergePlan): Promise<StageOutcome | null> {
  const { host, repo, settings } = run.scope;
  if (settings.clearCheck === undefined || writeModeOf(host, repo) !== "live") return null;
  const removal = await qualifyingRemoval(run);
  if (removal === null) return null;
  const handled = await standingRow(run.deps, run.scope, {
    threadKey: run.threadKey,
    kind: QUEUE_REMOVAL_HANDLED_EFFECT,
    key: `${run.head}:${removal.at}`,
    head: run.head,
  });
  if (handled?.state === "confirmed") {
    const row = await failureRow(run);
    // Not this pull request's failure, or a person settled it with a retry.
    if (row === null) return null;
    const decision = text(handled.detail?.["decision"]);
    const reason = text(handled.detail?.["reason"]);
    if (
      decision === "notice" &&
      (reason === UNCLEAR || reason === REPEATED || reason === UNFIXED)
    ) {
      if (await noticeStanding(run, reason)) return null;
      const stop = await withheld(run, plan.baseBranch);
      return stop ?? tellPerson(run, reason);
    }
    if (decision === "fix" && !row.told && !(await fixerPending(run))) {
      const stop = await withheld(run, plan.baseBranch);
      if (stop !== null) return stop;
      // Its round ended and changed nothing. Another one would end the same way.
      if (row.tried) return carryOut(run, removal, { kind: "notice", reason: UNFIXED });
      return fixerOutcome(run);
    }
    return null;
  }
  const judgement = await judge(run, removal, plan.baseBranch);
  if (judgement.kind === "wait") return carryOut(run, removal, judgement);
  const stop = await withheld(run, plan.baseBranch);
  if (stop !== null) return stop;
  return carryOut(run, removal, judgement);
}

/** The recorded queue failure at this head, for the fixer. Empty when there is none. */
export async function queueFailingChecks(bound: Bound): Promise<readonly FailingCheck[]> {
  const row = await failureRow(bound);
  if (row === null) return [];
  return row.checks.map((check) => ({ ...check, queueRemoval: row.removalAt }));
}

/** Whether a queue failure at this head holds the clear check back: the fixer has it, or a person. */
export async function queueFailureHeld(bound: Bound): Promise<"fixing" | "merge-test" | null> {
  const row = await failureRow(bound);
  if (row === null) return null;
  return row.told ? "merge-test" : "fixing";
}

/**
 * A trusted retry settles the failure that a person was told about: the clear
 * check may succeed again, and that removal is not judged a second time. One
 * that the fixer still has stays.
 */
export async function settleQueueFailure(
  deps: HandlerDeps,
  threadKey: string,
  head: string,
): Promise<void> {
  const kind = QUEUE_FAILURE_ELSEWHERE_EFFECT;
  const row = await rowInMode(deps.effects, { threadKey, kind, key: head, head }, false);
  if (failureDetail(row?.detail)?.told === true)
    await deps.effects.clearHead(threadKey, kind, head);
}

/**
 * Records how the fixer's round for a queue failure ended at this head.
 * `told`: a person knows, and the clear check waits for that person. `tried`: it
 * changed nothing and told nobody, so the next look does. Decided from the row
 * and never from the job: another fixer job may have replaced the one queued here.
 */
export async function endQueueRound(bound: Bound, end: "told" | "tried"): Promise<void> {
  const row = await failureRow(bound);
  if (row === null || row.told || (end === "tried" && row.tried)) return;
  await putRow(bound, QUEUE_FAILURE_ELSEWHERE_EFFECT, bound.head, {
    ...{ batchSha: row.batchSha, removalAt: row.removalAt, rounds: row.rounds },
    ...{ tried: true, told: end === "told" },
    checks: checksDetail(row.checks),
  });
}

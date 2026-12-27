/**
 * A pull request another program's merge queue threw out.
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
 * - The failure row is recorded before the fixer is queued. A repeated job
 *   after a crash queues the fixer again.
 * - One round of the fixer for a removal. After it a person decides; their
 *   retry makes the clear check a success again. Whether the other program then
 *   queues the commit is up to that program. A new failure starts anew.
 * - A conflict, a merge and a removal by hand are not handled here. A failure
 *   outside the code, or one that already failed on the parent commit, is left
 *   to the other program: no fixer and no notice. What cannot be told asks a
 *   person once.
 * - Shadow mode writes nothing. Consent, holds, the kill switch and the head
 *   are read again before a row or a notice is written. Checks that are
 *   still running write nothing: the next regular look reads them again.
 */
import { RateLimitedError, TransientError } from "../../core/types.js";
import type { HandlerContext, JsonObject, NewJob } from "../../core/types.js";
import { isHostError } from "../../forge/types.js";
import type { MergeQueue, QueueRemoval, Sha } from "../../forge/types.js";
import { noticeKey, tagHint } from "../notices.js";
import type { Notice } from "../types.js";

import { NOTICE_EFFECT, ownership, ownershipLost } from "./common.js";
import type { Scope } from "./common.js";
import type { HandlerDeps } from "./deps.js";
import { isDone, liveKeyOf, rowInMode, standingRow } from "./effect.js";
import type { FailingCheck } from "./fixPorts.js";
import type { QueueCheckView } from "./gateFacts.js";
import { holdsInForce } from "./holds.js";
import { noticeOf, stopNotice, tell } from "./mergeRun.js";
import type { Telling } from "./mergeRun.js";
import { readFailed } from "./queueEviction.js";
import type { QueueFailure } from "./queueEviction.js";
import {
  UNCLEAR,
  UNFIXED,
  attribute,
  checksDetail,
  failureDetail,
  repoPath,
} from "./queueElsewhereDecide.js";
import type {
  FailureDetail,
  Judgement,
  PersonReason,
  QueueRoundBase,
} from "./queueElsewhereDecide.js";
import { lookAtClearNow } from "./reviewCheck.js";
import { stepJob } from "./stages.js";
import { consentStop, headSince } from "./stageKit.js";

/** One removal of this head was decided. Key `<head>:<removal.at>`. */
export const QUEUE_REMOVAL_HANDLED_EFFECT = "queue-removal-handled";
/** The failed checks of the queue's commit for this head. Key: the head. */
export const QUEUE_FAILURE_ELSEWHERE_EFFECT = "queue-failure-elsewhere";

/** After this, a check that is still running is decided from what has finished. */
export const DECIDE_MS = 30 * 60_000;

const UNCLEAR_WHY =
  "The merge queue removed the pull request, and Hail could not tell why, or whether this change caused it.";
const UNFIXED_WHY =
  "The merge queue removed the pull request because a check failed. The fixer's round ended without a change.";
const WHY = { [UNCLEAR]: UNCLEAR_WHY, [UNFIXED]: UNFIXED_WHY };
const LOOK = "Look at the failure on the merge queue, and push a fix if this change caused it.";

/** A look at the pull request, and the words of its notices. */
type Look = Telling;

/** The fields of a merge run the row helpers use. A fix job has the same ones. */
export interface Bound {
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

async function stillQueued({ scope, ctx }: Look, queue: MergeQueue): Promise<boolean> {
  try {
    return (await queue.entry(scope.pr)) !== null;
  } catch (error) {
    if (retryable(error, ctx.signal)) throw error;
    throw new TransientError("the merge queue's entry could not be read");
  }
}

/** A removal that counts now, or null. Reads only. A failed read is retried. */
async function qualifyingRemoval(run: Look): Promise<QueueRemoval | null> {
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
  if (pull.state !== "open" || pull.headSha !== head) return null;
  // Queued again: this removal has not let it go. Leave it unmarked, so a later one counts.
  // The queue is asked, because GitHub's answer about the pull request does not say it.
  if (await stillQueued(run, queue)) return null;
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

async function putRow(
  run: Pick<Bound, "deps" | "threadKey" | "head">,
  kind: string,
  key: string,
  detail: JsonObject,
): Promise<void> {
  const { deps, threadKey, head } = run;
  const effectKey = await liveKeyOf(deps, { threadKey, kind, key, head });
  // Reserve binds the head, so a trusted retry can clear it. Confirm replaces the detail.
  await deps.effects.reserve(threadKey, kind, effectKey, head);
  await deps.effects.confirm(threadKey, kind, effectKey, detail);
}

/** Whether something may still be written: consent, holds, the kill switch and the head, read again. */
async function mayGoOn(run: Look): Promise<boolean> {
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
  if (stopped) return false;
  if ((await consentStop(deps, ctx, "merge.skipped", scope.pr)) !== null) return false;
  const pull = await scope.host.prs.get(scope.pr);
  if (pull.state !== "open" || pull.headSha !== head) return false;
  const comments = await scope.host.comments.list({ kind: "pr", ...scope.pr });
  const holds = await holdsInForce(deps, scope, threadKey, pull, Promise.resolve(comments));
  return holds.byCommand.length + holds.inBody.length === 0;
}

function words(run: Look, reason: PersonReason): { why: string; actions: readonly string[] } {
  const retry = tagHint(run.scope.settings.tags.retry);
  const again = `If this commit is fine, comment ${retry}. Until then the check for the other merger stays pending.`;
  return { why: WHY[reason], actions: [LOOK, again] };
}

function personNotice(run: Look, reason: PersonReason): Notice {
  const { why, actions } = words(run, reason);
  return noticeOf(run, stopNotice(run, reason, why, actions));
}

/** The commit the queue built its commit on, or undefined when it cannot be read. */
async function builtOn(
  run: { readonly scope: Scope; readonly ctx: Pick<HandlerContext, "signal"> },
  batchSha: Sha,
): Promise<Sha | undefined> {
  try {
    return (await run.scope.host.mergeQueue?.builtOn?.(run.scope.repo, batchSha)) ?? undefined;
  } catch (error) {
    if (retryable(error, run.ctx.signal)) throw error;
    return undefined;
  }
}

/**
 * What a person needs after a round without a change: where the fixer worked,
 * or why none ran. Hail does not know that the test passes there, so the
 * notice says what was tried and not more.
 */
async function unfixedWords(
  run: Look,
  batchSha: Sha | undefined,
  round: QueueRoundBase | undefined,
): Promise<{ why: string; first: string }> {
  const parent = batchSha === undefined ? undefined : await builtOn(run, batchSha);
  if (batchSha === undefined || parent === undefined) return { why: UNFIXED_WHY, first: LOOK };
  const [head, batch, base] = [run.head, batchSha, parent].map((sha) => `\`${sha.slice(0, 12)}\``);
  const failed = `A check failed on the merge queue's commit ${batch}, which was built on ${base}`;
  switch (round) {
    case "newest":
      return {
        why: `${failed}. The fixer worked on ${head} with the newest base branch merged in, and changed nothing.`,
        first: LOOK,
      };
    case "never":
      return {
        why: `${failed}. The base branch never got that commit, so it belongs to a pull request ahead in the queue. Hail could not see the failure without it and ran no fixer.`,
        first:
          "Look whether the failure comes from the pull request ahead, and push a fix if this change caused it.",
      };
    case "conflict":
      return {
        why: `${failed}. The newest base branch conflicts with ${head}, so Hail ran no fixer.`,
        first:
          "Merge the base branch into this branch and settle the conflict: the new commit starts the loop again.",
      };
    case "limit":
      return {
        why: `${failed}. The fixer has worked on such failures of this pull request as often as \`fix.max_queue_repairs\` allows, so Hail ran none.`,
        first: LOOK,
      };
    case undefined:
  }
  return {
    why: `${failed}: a commit of the base branch, or of a pull request ahead in the queue. The fixer worked at the pull request's own head ${head}, without the newer commits of the base branch, and changed nothing.`,
    first: `If the test passes at ${head}, it fails only together with newer changes. Merge the base branch into this branch once it has them: the new commit starts the loop again.`,
  };
}

async function tellPerson(
  run: Look,
  reason: PersonReason,
  batchSha: Sha | undefined,
  round?: QueueRoundBase,
): Promise<NewJob[]> {
  const { scope, threadKey } = run;
  const { why, actions } = words(run, reason);
  const look = lookAtClearNow(scope.settings, threadKey, reason);
  if (reason !== UNFIXED) return [tell(run, reason, why, actions), ...look];
  const { why: tried, first } = await unfixedWords(run, batchSha, round);
  const steps = first === LOOK ? actions : [first, ...actions];
  return [tell(run, reason, tried, steps), ...look];
}

async function noticeStanding(run: Look, reason: PersonReason): Promise<boolean> {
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

async function fixerPending(run: Look): Promise<boolean> {
  const jobs = await run.deps.jobs.list({
    threadKey: run.threadKey,
    kinds: ["run.fixer"],
    states: ["queued", "claimed"],
  });
  return jobs.some(
    (job) => job.payload["source"] === "queue" && job.payload["headSha"] === run.head,
  );
}

function startFixer(run: Look): NewJob[] {
  const { scope, threadKey, head } = run;
  const job = stepJob("run.fixer", threadKey, head);
  return [
    { ...job, payload: { ...job.payload, source: "queue" } },
    ...lookAtClearNow(scope.settings, threadKey, "queue-failure"),
  ];
}

async function parentChecks(
  run: Look,
  batchSha: Sha,
  base: string,
): Promise<"unread" | readonly QueueCheckView[]> {
  const { scope, deps, ctx } = run;
  if (deps.facts.queueChecks === undefined) return "unread";
  try {
    const parent = await builtOn(run, batchSha);
    if (parent === undefined) return "unread";
    const found = await deps.facts.queueChecks(scope.repo, parent, base);
    // No per-check states: a required-only failure list cannot show a pass.
    return found.checks ?? "unread";
  } catch (error) {
    if (retryable(error, ctx.signal)) throw error;
    return "unread";
  }
}

async function changedPaths(run: Look): Promise<ReadonlySet<string>> {
  try {
    const files = await run.scope.host.prs.files(run.scope.pr);
    return new Set(files.map((file) => repoPath(file.path)));
  } catch (error) {
    if (retryable(error, run.ctx.signal)) throw error;
    throw new TransientError("the changed files could not be read");
  }
}

/** What this removal asks for, from reads alone. */
async function judge(run: Look, removal: QueueRemoval, base: string): Promise<Judgement> {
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
  if (read.running && !expired) return { kind: "wait" };
  const changed = await changedPaths(run);
  const needsParent = read.failed.some((check) => {
    const file = check.line?.file;
    return !check.outsideCode && (file === undefined || !changed.has(repoPath(file)));
  });
  const parent = needsParent ? await parentChecks(run, batchSha, base) : [];
  const blamed = attribute(read.failed, changed, parent, expired);
  if (blamed.kind === "wait") return { kind: "wait" };
  if (blamed.kind !== "ours") return blamed;
  return { kind: "fix", checks: blamed.checks };
}

async function markHandled(
  run: Look,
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
  run: Look,
  removal: QueueRemoval,
  judgement: Exclude<Judgement, { kind: "wait" }>,
): Promise<NewJob[]> {
  const { ctx, head } = run;
  if (judgement.kind === "skip") {
    await markHandled(run, removal, "skip");
    ctx.log.event("merge.queue-elsewhere", { head, decision: "skip", why: judgement.why });
    return [];
  }
  if (judgement.kind === "notice") {
    const row = await failureRow(run);
    await putRow(run, QUEUE_FAILURE_ELSEWHERE_EFFECT, head, {
      ...{ batchSha: removal.batchSha ?? "", removalAt: removal.at },
      ...{ tried: true, told: true, reason: judgement.reason },
      ...(row?.base === undefined ? {} : { base: row.base }),
      checks: checksDetail(judgement.reason === UNCLEAR ? [] : (row?.checks ?? [])),
    });
    await markHandled(run, removal, "notice", judgement.reason);
    ctx.log.event("merge.queue-elsewhere", { head, decision: "notice", why: judgement.reason });
    return tellPerson(run, judgement.reason, removal.batchSha, row?.base);
  }
  await putRow(run, QUEUE_FAILURE_ELSEWHERE_EFFECT, head, {
    ...{ batchSha: removal.batchSha ?? "", removalAt: removal.at },
    ...{ tried: false, told: false },
    checks: checksDetail(judgement.checks),
  });
  await markHandled(run, removal, "fix");
  ctx.log.event("merge.queue-elsewhere", { head, decision: "fix" });
  return startFixer(run);
}

/** What is still to do for a removal that was decided before: a job of it may have been lost. */
async function carryOn(
  run: Look,
  removal: QueueRemoval,
  row: FailureDetail | null,
  handled: JsonObject | null,
): Promise<NewJob[]> {
  // Not this pull request's failure, or a person settled it with a retry.
  if (row === null) return [];
  const decision = text(handled?.["decision"]);
  if (decision !== "fix" || (await fixerPending(run))) return [];
  if (!(await mayGoOn(run))) return [];
  // Its round ended and changed nothing. Another one would end the same way.
  if (row.tried) return carryOut(run, removal, { kind: "notice", reason: UNFIXED });
  return startFixer(run);
}

/**
 * What another program's removal asks for. Called by every look at a check
 * that says clear, fixing or merge-test (`checks.publish.clear`), whatever the gate waits
 * for: that program does not wait for the gate.
 */
export async function onQueueRemoval(run: Look): Promise<NewJob[]> {
  const removal = await qualifyingRemoval(run);
  if (removal === null) return [];
  const handled = await standingRow(run.deps, run.scope, {
    threadKey: run.threadKey,
    kind: QUEUE_REMOVAL_HANDLED_EFFECT,
    key: `${run.head}:${removal.at}`,
    head: run.head,
  });
  const row = await failureRow(run);
  if (row?.told === true) {
    // A person decides now, also about a later removal. But the row says so before the notice is
    // queued: a job that died in between tells them here.
    if (row.reason === undefined || row.removalAt !== removal.at) return [];
    if ((await noticeStanding(run, row.reason)) || !(await mayGoOn(run))) return [];
    await markHandled(run, removal, "notice", row.reason);
    return tellPerson(run, row.reason, removal.batchSha, row.base);
  }
  if (handled?.state === "confirmed") return carryOn(run, removal, row, handled.detail ?? null);
  const { baseBranch } = await run.scope.host.prs.get(run.scope.pr);
  const judgement = await judge(run, removal, baseBranch);
  if (judgement.kind === "wait") {
    run.ctx.log.event("merge.queue-elsewhere", { head: run.head, decision: "wait" });
    return [];
  }
  return (await mayGoOn(run)) ? carryOut(run, removal, judgement) : [];
}

/** The recorded queue failure at this head, for the fixer. Empty when there is none. */
export async function queueFailingChecks(bound: Bound): Promise<readonly FailingCheck[]> {
  const row = await failureRow(bound);
  if (row === null) return [];
  return row.checks.map((check) => ({ ...check, queueRemoval: row.removalAt }));
}

/**
 * When the queue let go of this head for the failure on record, and the commit
 * it had built on; that one is absent when the code host cannot say. Null
 * without such a failure.
 */
export async function queueFailureAt(
  bound: Bound,
  ctx: Pick<HandlerContext, "signal">,
): Promise<{ readonly removalAt: string; readonly parent?: Sha } | null> {
  const row = await failureRow(bound);
  if (row === null) return null;
  const parent = await builtOn({ scope: bound.scope, ctx }, row.batchSha);
  return { removalAt: row.removalAt, ...(parent === undefined ? {} : { parent }) };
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
  const failure = failureDetail(row?.detail);
  if (failure?.told !== true) return;
  // Marked first: a job that died before it did so would judge the removal again.
  const key = `${head}:${failure.removalAt}`;
  const bound = { deps, threadKey, head };
  await putRow(bound, QUEUE_REMOVAL_HANDLED_EFFECT, key, { decision: "settled" });
  await deps.effects.clearHead(threadKey, kind, head);
}

/**
 * Records how the fixer's round for a queue failure ended at this head.
 * `told`: a person knows, and the clear check waits for that person. `tried`: it
 * changed nothing and told nobody, so the next look does. Decided from the row
 * and never from the job: another fixer job may have replaced the one queued here.
 */
export async function endQueueRound(
  bound: Bound,
  end: "told" | "tried",
  base?: QueueRoundBase,
): Promise<void> {
  const row = await failureRow(bound);
  if (row === null || row.told || (end === "tried" && row.tried)) return;
  await putRow(bound, QUEUE_FAILURE_ELSEWHERE_EFFECT, bound.head, {
    ...{ batchSha: row.batchSha, removalAt: row.removalAt },
    ...{ tried: true, told: end === "told" },
    ...(base === undefined ? {} : { base }),
    checks: checksDetail(row.checks),
  });
}

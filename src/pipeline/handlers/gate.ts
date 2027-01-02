import { FOLLOWS_QUEUE } from "../../core/killSwitch.js";
import { RateLimitedError } from "../../core/types.js";
import type { Handler, HandlerContext, NewJob, WaitTrigger } from "../../core/types.js";
import { decideStop } from "../gate/evaluate.js";
import type { GateDecision } from "../gate/evaluate.js";
import { lostBaseNotice, lostBaseRemark } from "../gate/lostBase.js";
import { awaitsScan, BASE_STACKED, lacksScan } from "../gate/predicates.js";
import { limitNoticeKind } from "../limits/verdict.js";
import { APPROVAL_WAITS } from "../merge/eligibility.js";
import {
  buildNotice,
  gateBlockedNotice,
  noticeKey,
  retryAction,
  roundBrakeNotice,
} from "../notices.js";
import { DEFAULT_MAX_COMMENT_CHARS, guardOutbound } from "../outboundGuard.js";
import type { Blocker, GateResult, Notice } from "../types.js";

import { THREADS_FIRST, fixedBeforeThreads } from "./advisoryFix.js";
import { askForApproval, onlyApprovalsMissing } from "./approvalNotice.js";
import { NOTICE_EFFECT, baseTipOf, ignore, isOutcome, stopJob } from "./common.js";
import type { RepoSettings, StagePolicy } from "./deps.js";
import { isDone, recordFact, standingRow } from "./effect.js";
import type { GateAdvisory, GateDeps, GateFacts } from "./gateFacts.js";
import { factsOrTakeBack, showClear } from "./clearCheck.js";
import { showReviews, unpublishedBlocker } from "./reviewCheck.js";
import { COMMENT_LOOK_MS, NEW_COMMENTS, ROLE_UNREAD, commentWaitKey } from "./newComments.js";
import { recordFailedScan, SCANS } from "./scan.js";
import type { ScanFacts } from "./scan.js";
import { scansFinished, scanStop } from "./scanNotice.js";
import { inTurn, skippedNote } from "./mergeTurn.js";
import { postOnce } from "./post.js";
import {
  judge,
  orUndecided,
  recordDecision,
  reviewsUsed,
  UndecidedError,
} from "./shadowDecision.js";
import type { DecisionTarget } from "./shadowDecision.js";
import { decideUnpushed } from "./shadowGate.js";
import { entryOf, loopStepOf, skipMeasured, stepJob, updateFacts, OVERDUE_LOOK } from "./stages.js";
import { gateMissing, openStage } from "./stageKit.js";
import type { StageOutcome, StageTarget } from "./stageKit.js";
import { reopenThreads } from "./threadRecord.js";
import { passedOver, tellUncounted } from "./uncounted.js";

/** Effect kind recording when a quiet stop of the gate began: key `<head>:<reason>`, detail `{ since }`, bound to the head. */
export const GATE_WAIT_EFFECT = "gate-wait";
/** Effect kind recording when the wait for the security scans began: key `<head>`, detail `{ since }`, bound to the head. */
export const SCAN_WAIT_EFFECT = "scan-wait";
/** Effect kind of one advisory comment: key `<reason>:<head>`, bound to the head. */
export const ADVISORY_EFFECT = "gate-advisory";
/** Log event of a gate job that ended without a decision. */
const EVENT = "gate.skipped";
/** How soon a `wait` is looked at again. */
const WAIT_RETRY_MS = 5 * 60_000;
/**
 * How soon a parked gate looks again by itself, and an external review that
 * waits for an answer polling does not report. Events wake them at once; this
 * look is for events that got lost. Where no webhook reports the checks, a gate
 * that waits for them looks sooner (`checksLookMs`).
 * An hour, because a look costs about 20 to 25 requests on GitHub: 100 parked
 * pull requests then use half of its usual limit of 5,000 an hour.
 */
export const PARK_LOOK_MS = 60 * 60_000;
/** The stops that end when a check reports. */
const CHECK_WAITS: ReadonlySet<string> = new Set(["checks-pending", "checks-missing"]);

/** The condition `host-rules` waits for people to approve the current head. */
const APPROVALS_MISSING = "approvals-missing";

/** Whether a park is told when it begins, because only a person can end it and may not know that Hail waits. */
function announced(reason: string, on: Pick<ActOn, "tellMissing">): boolean {
  // After Hail's own push, or a change of the base, people may have approved before that.
  return reason === BASE_STACKED || (reason === APPROVALS_MISSING && on.tellMissing);
}

/** The one notice for a lost change of the base, when this stop is that one. */
function withLostBase(notice: Notice, facts: GateFacts, head: string, tag: string): Notice {
  return lostBaseNotice(
    notice,
    facts.scans["base-changes"],
    facts.inputs.acceptedBaseLoss ?? [],
    head,
    tag,
  );
}

/** Whether the code host names Hail's own account as the last pusher of the head. */
function pushedBySelf({ inputs }: GateFacts): boolean {
  const rules = inputs.checks.hostRules;
  const pusher = rules.state === "read" ? rules.lastPusher : null;
  const id = pusher?.ok === true ? pusher.value?.id : undefined;
  return id !== undefined && inputs.replyAuthors.selfIds?.includes(id) === true;
}

/**
 * The job that carries out the merge the gate passed for `head`.
 *
 * Invariant: the dedupe key carries the head, unlike a stage job's. The pass
 * is for one commit, so a queued job for an older commit never stands in for
 * it; that one finds the head moved and merges nothing.
 */
export function executeJob(threadKey: string, head: string): NewJob {
  return {
    kind: "run.merge",
    threadKey,
    dedupeKey: `${threadKey}:run.merge:execute:${head}`,
    payload: { headSha: head, execute: true },
  };
}

/**
 * The look at a merge-queue entry of `head` that the gate itself does not let
 * go on. Somebody else queued the pull request, and the queue waits for Hail's
 * own check, which is about the reviews and not about the whole gate.
 */
export function lookForGate(threadKey: string, head: string): NewJob {
  const job = executeJob(threadKey, head);
  return { ...job, payload: { ...job.payload, waitsFor: FOLLOWS_QUEUE, [LOOK_FOR_GATE]: true } };
}

/** Marks a look at a merge-queue entry while the gate waits or has refused. What ends that is the gate's. */
export const LOOK_FOR_GATE = "lookForGate";

/** True for the job built by {@link executeJob}. */
export function isExecuteJob(payload: Readonly<Record<string, unknown>>): boolean {
  return payload["execute"] === true;
}

/** What wakes a wait, by what it waits for. A trusted command and a push always do. */
function triggersFor(reason: string): WaitTrigger[] {
  const always: WaitTrigger[] = ["command", "push"];
  if (reason.startsWith("checks-")) return [...always, "checks"];
  if (reason.startsWith("external-")) return [...always, "review", "comment", "checks"];
  if (reason.startsWith("approvals-") || APPROVAL_WAITS.includes(reason))
    return [...always, "review"];
  // A changed base arrives as a change of the pull request itself.
  if (reason === "draft" || reason === BASE_STACKED) return [...always, "label", "manual"];
  return [...always, "base-moved", "timer"];
}

/** The clock of the wait for the security scans of `head`. */
const scanWaitKey = (threadKey: string, head: string) => ({
  ...{ threadKey, kind: SCAN_WAIT_EFFECT, key: head, head },
});

/**
 * When a quiet stop began: the first time the gate saw it at this head, kept
 * as an effect of the thread.
 *
 * Invariant: the first sighting wins, so evaluating again can never push a
 * wait's expiry out. The record is bound to the head, so a trusted retry
 * (`clearHead`) starts the wait afresh and a new head has its own. A wait
 * seen in shadow mode is flagged and does not count once live. The wait for
 * the security scans has one clock per head for all of them, whatever
 * happens to the base branch meanwhile: only results for all end it
 * ({@link endScanWait}).
 */
async function waitSince(
  deps: GateDeps,
  target: StageTarget,
  threadKey: string,
  head: string,
  blocker: Blocker,
  now: Date,
): Promise<Date> {
  const key = lacksScan(blocker)
    ? scanWaitKey(threadKey, head)
    : blocker.reason === NEW_COMMENTS || blocker.reason === ROLE_UNREAD
      ? commentWaitKey(threadKey, head)
      : { threadKey, kind: GATE_WAIT_EFFECT, key: `${head}:${blocker.reason}`, head };
  const stored = async (): Promise<Date | null> => {
    const since = (await standingRow(deps, target, key))?.detail?.["since"];
    const ms = typeof since === "string" ? Date.parse(since) : Number.NaN;
    return Number.isNaN(ms) ? null : new Date(ms);
  };
  const known = await stored();
  if (known !== null) return known;
  await recordFact(deps, target, key, { since: now.toISOString() });
  return (await stored()) ?? now;
}

/**
 * Ends the wait for the scans when all have a result or need none. A result
 * that grows too old later is then waited for anew, and not told as overdue
 * at once.
 */
async function endScanWait(
  deps: GateDeps,
  target: StageTarget,
  threadKey: string,
  head: string,
  scans: ScanFacts,
): Promise<void> {
  const settled = ["clean", "blocked", "not-scanned"];
  if (!SCANS.every((scan) => settled.includes(scans[scan]?.outcome ?? "not-scanned"))) return;
  if ((await standingRow(deps, target, scanWaitKey(threadKey, head))) === null) return;
  await deps.effects.clearHead(threadKey, SCAN_WAIT_EFFECT, head);
}

/**
 * The decision with the earlier of two expiries for the same quiet stop: one
 * counted from the head's first sighting, one from the stop's own start.
 * Pure. Invariant: knowing more about when a wait began never extends it.
 */
function withEarliestExpiry(decision: GateDecision, bound: Blocker): GateDecision {
  if (decision.kind !== "park" && decision.kind !== "wait") return decision;
  const { blocker } = decision;
  if (blocker.reason !== bound.reason || bound.expiresAt === undefined) return decision;
  if (blocker.expiresAt !== undefined && blocker.expiresAt <= bound.expiresAt) return decision;
  return { ...decision, blocker: { ...blocker, expiresAt: bound.expiresAt } };
}

/**
 * The handler of `run.merge`: the merge gate. It reads every fact fresh,
 * evaluates the repository's one predicate list and acts on the stop
 * taxonomy. A job that carries the gate's pass (`executeJob`) is handed to
 * `execute`, the merge executor. Without one the gate still decides, and a
 * pass ends there: no job is queued that nobody would handle.
 *
 * Invariants:
 * - Every stop kind is handled, and each leaves the thread in exactly one
 *   state: a queued job (pass, route, wait, retry), a wait with an expiry
 *   and a follow-up (park, wait), one notice job (refuse), or nothing because
 *   nothing is due (skip).
 * - A quiet stop's expiry is measured from the first time it was seen at
 *   this head and is never extended; evaluated past it, the stop comes back
 *   as a refusal and posts one notice.
 * - The gate writes five things to the code host: an advisory rule's comment,
 *   once per (reason, head); the comment about a request for changes that does
 *   not block, once per account (`tellUncounted`); a thread opened again
 *   (`reopenThreads`); that only an approval is missing, once per reason
 *   (`askForApproval`); and Hail's own check for the reviews when its state
 *   changed (`publishReviewCheck`). Follow-ups are stored with the job's ending in
 *   one write, so a redelivered job repeats nothing.
 * - A review or fix round is enqueued only when the stage is switched on and
 *   the loop governor agrees.
 * - In shadow mode every decision is recorded (`recordDecision`), however it
 *   ends, so the row at a head is the newest answer. The next step of the loop
 *   and a pull request that opted out only replace an older answer. A pass is
 *   recorded by the merge, which decides the rest, and an evaluation that
 *   fails is recorded as undecided.
 * - A job that names a commit of shadow mode is decided by `decideUnpushed`
 *   and never reaches the merge.
 */
export function gateHandler(deps: GateDeps, execute?: Handler): Handler {
  return async (ctx): Promise<StageOutcome> => {
    if (isExecuteJob(ctx.job.payload)) {
      if (execute !== undefined) return execute(ctx);
      return ignore(ctx, EVENT, "no-merge-executor", "no merge executor is registered");
    }
    const threadKey = ctx.job.threadKey;
    const target = await openStage(deps, ctx, EVENT);
    if (isOutcome(target)) return target;
    const at = { deps, ctx, scope: target, threadKey, head: target.pull.headSha };
    if (ctx.job.payload["unpushedSha"] !== undefined) return decideUnpushed(at);
    return orUndecided(at, () => evaluate(at, target, execute !== undefined));
  };
}

/** What stands against a merge when the gate passed and no merge handler is registered. */
const NOBODY_MERGES: Blocker = {
  ...{ predicate: "merge-mode", reason: "no-merge-executor", stop: "park" },
  message: "Nothing here carries out the merge.",
};

/** One evaluation of the gate, carried out. */
async function evaluate(
  at: DecisionTarget,
  target: StageTarget,
  canMerge: boolean,
): Promise<StageOutcome> {
  const { deps, ctx, threadKey } = at;
  await recordFailedScan(deps, target, threadKey, ctx.job.payload);
  const facts = await factsOrTakeBack(deps, ctx, target, threadKey, target.pull.headSha);
  // Built for this decision from the facts just read: the optional rules judge this head.
  const setup = deps.gateFor(target.repo, facts.rules);
  const head = facts.snapshot.pr.ok ? facts.snapshot.pr.value.headSha : target.pull.headSha;
  if (setup === null) return gateMissing(ctx, EVENT, threadKey, head, target.settings.tags.retry);
  await endScanWait(deps, target, threadKey, head, facts.scans);
  const mergedElsewhere = target.settings.clearCheck !== undefined && setup.merge.mode === "manual";
  const decide = (inputs: GateFacts["inputs"]): GateDecision => {
    const result = setup.gate.evaluate(facts.snapshot, inputs);
    return decideStop(mergedElsewhere ? budgetLast(result) : result);
  };
  let decision = decide(facts.inputs);
  /** The pull request is in a merge queue that may wait for Hail's own check. */
  let inQueue = false;
  if (
    (decision.kind === "park" || decision.kind === "wait") &&
    decision.blocker.retryAt === undefined
  ) {
    // Evaluate again with the time this stop began, so its expiry is the first one, not a new one.
    const bound = decision.blocker;
    const { reason } = bound;
    const { takenAt } = facts.snapshot;
    const since = await waitSince(deps, target, threadKey, head, bound, takenAt);
    const inputs = { ...facts.inputs, waitingSince: { reason, since } };
    decision = withEarliestExpiry(decide(inputs), bound);
  }
  const { files } = facts.rules;
  const pull = facts.snapshot.pr.ok ? facts.snapshot.pr.value : target.pull;
  const request = { threadKey, scope: target, pull, files, setup, log: ctx.log };
  // Before the order is asked: a new place in the line clears the note.
  const note = decision.kind === "skip" ? null : await skippedNote(deps, request);
  if (note !== null) await advise(deps, ctx, target, threadKey, [note]);
  const turn =
    decision.kind === "merge" && !canMerge
      ? { decision, wake: [] }
      : await inTurn(deps, request, decision);
  decision = turn.decision;
  // The record of what the decision rests on: a scan that is off reads "not-scanned", never "clean".
  // One event per scan: a field named after secrets would be redacted.
  for (const scan of SCANS) {
    const outcome = facts.scans[scan]?.outcome;
    if (outcome !== undefined) ctx.log.event("gate.scan", { head, scan, outcome });
  }
  if (decision.kind !== "skip") {
    const { reviewCheck } = target.settings;
    const shown = await showReviews(deps, ctx, target, facts);
    // After the other check: whoever merges on this one reads that one first.
    await showClear(deps, ctx, target, threadKey, head, facts);
    inQueue =
      shown !== "off" && facts.snapshot.pr.ok && facts.snapshot.pr.value.inMergeQueue === true;
    if (shown === "refused" && decision.kind === "merge" && reviewCheck !== undefined) {
      const blocker = unpublishedBlocker(reviewCheck);
      decision = { kind: "refuse", blocker, blockers: [blocker], notice: true };
    }
    // Before the merge is queued: a comment that cannot be posted fails the job, and nothing is merged.
    const merging = decision.kind === "merge";
    await tellUncounted(deps, ctx, target, threadKey, passedOver(facts), merging);
    const said = setup.advisories?.(facts.snapshot) ?? [];
    await advise(deps, ctx, target, facts.snapshot.threadKey, said);
    if (target.settings.lostBaseChanges === "report") {
      const remark = lostBaseRemark(
        facts.scans["base-changes"],
        facts.inputs.acceptedBaseLoss ?? [],
        head,
        target.settings.tags.acceptBaseLoss,
      );
      if (remark !== null) {
        await advise(deps, ctx, target, facts.snapshot.threadKey, [
          { ...remark, head, untrusted: true },
        ]);
      }
    }
    const { internal, external } = deps.stages(target.repo);
    const threads = facts.snapshot.threads.ok ? facts.snapshot.threads.value : [];
    const reviewed = internal === "required" || external === "required";
    await reopenThreads(deps, ctx, target, threads, facts.inputs.replyAuthors, reviewed);
  }
  // Before the stop itself: what was told about the scans, and whether it still holds.
  const tell =
    decision.kind === "skip" ? [] : await scansFinished(deps, target, threadKey, head, facts.scans);
  const scanTold = await scanStop(deps, target, threadKey, head, decision);
  decision = scanTold.decision;
  const look = inQueue ? [lookForGate(threadKey, head)] : [];
  const lost = decision.kind === "skip" ? [] : (facts.newComments?.jobs ?? []);
  const fixed = await fixedBeforeThreads(deps, ctx, target, { threadKey, head }, decision, facts);
  if (fixed !== null) {
    ctx.log.event("gate.blocked", { head, reason: THREADS_FIRST, stop: "route" });
    return {
      kind: "done",
      reason: THREADS_FIRST,
      summary: "the fixer answers the open threads before a person is told",
      followUps: [...turn.wake, ...tell, ...fixed, ...look, ...lost],
    };
  }
  let said: Notice | null = null;
  const limits: Blocker[] = [];
  const acted = await act(deps, ctx, decision, {
    threadKey,
    head,
    retryTag: target.settings.tags.retry,
    ...(target.settings.checksLookMs === undefined
      ? {}
      : { checksLookMs: target.settings.checksLookMs }),
    stages: deps.stages(target.repo),
    baseTip: () => baseTipOf(target, target.pull),
    canMerge,
    mergedElsewhere,
    reportLostBase: target.settings.lostBaseChanges === "report",
    scans: facts.scans,
    scanStopTold: scanTold.told,
    tellMissing: pushedBySelf(facts) || facts.snapshot.voided?.noted === true,
    notice: (notice) => {
      const overlaid = withLostBase(notice, facts, head, target.settings.tags.acceptBaseLoss);
      return (said = setup.notice?.(overlaid) ?? overlaid);
    },
    // A blocker, not a wait that ends by itself: only a person helps here, and is told now.
    atLimit: ({ reason, detail }) =>
      limits.push({ predicate: "stop", reason, message: detail, stop: "refuse" }),
    askForApproval: (missing) => askForApproval(deps, ctx, target, { threadKey, head }, missing),
    noticeStands: (reason) => {
      const key = noticeKey({ kind: "gate-blocked", reason, head });
      return isDone(deps, target, { threadKey, kind: NOTICE_EFFECT, key });
    },
  });
  // A pass that goes on is recorded by the merge, which decides the rest.
  const goesOn = (acted.followUps ?? []).length > 0 && said === null;
  const outcome = { ...acted, followUps: [...turn.wake, ...tell, ...(acted.followUps ?? [])] };
  if (decision.kind === "merge" && goesOn) return outcome;
  if (decision.kind === "refuse") {
    // Told or told already: the row names the notice a live run stands on.
    const context = { threadKey, head, retryTag: target.settings.tags.retry };
    const built = withLostBase(
      gateBlockedNotice(context, decision.blockers),
      facts,
      head,
      target.settings.tags.acceptBaseLoss,
    );
    said ??= setup.notice?.(built) ?? built;
  }
  const blockers = decision.kind === "merge" ? [NOBODY_MERGES] : decision.blockers;
  const judgement = judge([...blockers, ...limits], said);
  const judged = { ...reviewsUsed(facts.snapshot), ...judgement, notice: said };
  // The next step of the loop and a pull request that opted out are no answer of their own. The
  // answer about a stored fix stays while the loop goes on: the loop ends at that commit again.
  if (decision.kind === "skip") {
    await recordDecision({ ...at, head }, { ...judged, onlyReplace: "any" });
  } else if (decision.kind === "route" && goesOn) {
    await recordDecision({ ...at, head }, { ...judged, onlyReplace: "same-commit" });
  } else {
    await recordDecision({ ...at, head }, judged);
  }
  // Their events are late or lost, so nobody else would handle these comments.
  if (lost.length > 0) ctx.log.event("gate.comments-found", { head, comments: lost.length });
  if (lost.length + look.length === 0) return outcome;
  return { ...outcome, followUps: [...(outcome.followUps ?? []), ...look, ...lost] };
}

/**
 * Posts what the advisory rules and the merge order have to say, once per (reason, head) or as they ask.
 *
 * Invariants: an advisory never changes the decision; it is posted through
 * `postOnce` (consent re-read, the effect ledger, held back in shadow mode),
 * its text is the rule's fixed wording through the outbound guard, and it is
 * not posted at all when the gate ended on absent consent. An advisory marked
 * untrusted holds text of the pull request: that prose is guarded first, and
 * the host marker is added afterwards so the marker itself is not defanged.
 */
async function advise(
  deps: GateDeps,
  ctx: HandlerContext,
  target: StageTarget,
  threadKey: string,
  advisories: readonly GateAdvisory[],
): Promise<void> {
  const prefix = target.settings.markerNamespace ?? "hail";
  for (const advisory of advisories) {
    const { once } = advisory;
    const about = once === undefined ? `head=${advisory.head}` : `once=${once}`;
    const marker = `<!-- ${prefix}: advisory reason=${advisory.reason} ${about} -->`;
    const tags = Object.values(target.settings.tags);
    const prose = [
      advisory.what,
      advisory.why,
      ...advisory.actions.map((line) => `- ${line}`),
    ].join("\n\n");
    const said = advisory.untrusted
      ? guardOutbound(prose, {
          origin: "untrusted",
          maxChars: DEFAULT_MAX_COMMENT_CHARS,
          commandTags: tags,
        }).text
      : prose;
    const body = guardOutbound(`${said}\n\n${marker}`, {
      origin: "host",
      maxChars: DEFAULT_MAX_COMMENT_CHARS,
      commandTags: tags,
    }).text;
    const result = await postOnce(deps, ctx, target, {
      threadKey,
      effectKind: ADVISORY_EFFECT,
      effectKey: `${advisory.reason}:${once ?? advisory.head}`,
      head: advisory.head,
      body,
      isThisPost: (comment) => comment.body.includes(marker),
    });
    ctx.log.event("gate.advisory", { reason: advisory.reason, head: advisory.head, result });
  }
}

interface ActOn extends Pick<RepoSettings, "checksLookMs"> {
  /** Applies the repository's notice templates to a stop notice. */
  notice(notice: Notice): Notice;
  /** Told when the loop waits for a person at one of its limits instead of taking the next step. */
  atLimit(limit: { readonly reason: string; readonly detail: string }): void;
  /** Says once in the pull request that only these approvals are missing. */
  askForApproval(missing: readonly Blocker[]): Promise<void>;
  /** Whether the gate's notice with this reason was posted for this head. */
  noticeStands(reason: string): Promise<boolean>;
  /** Whether the refusal is that a scan did not finish, and people know it for this head. */
  readonly scanStopTold: boolean;
  readonly threadKey: string;
  readonly head: string;
  /** False when no merge executor is registered: a pass is then recorded and nothing is queued. */
  readonly canMerge: boolean;
  /** Another program merges on the check that nothing holds the pull request back (`checks.publish.clear`). */
  readonly mergedElsewhere: boolean;
  /** Report mode still asks for a comparison that has not been stored, and the pass does not wait for it. */
  readonly reportLostBase: boolean;
  readonly retryTag: string;
  readonly scans: ScanFacts;
  /** True when earlier approvals stopped counting because Hail pushed the head, or because the base branch changed. */
  readonly tellMissing: boolean;
  readonly stages: StagePolicy;
  /** Reads the tip of the base branch. Asked only before an update. */
  baseTip(): Promise<string>;
}

const isBudget = ({ reason }: Blocker): boolean => reason === "budget-exhausted";

/**
 * The same result with the budget behind everything else. It pays for agents and for nothing else,
 * so a wait that ends by itself stays quiet, and an agent that is needed says itself that it cannot run.
 */
function budgetLast(result: GateResult): GateResult {
  if (result.kind === "pass") return result;
  const others = result.blockers.filter((blocker) => !isBudget(blocker));
  return { ...result, blockers: [...others, ...result.blockers.filter(isBudget)] };
}

/** Carries out one gate decision. Exhaustive over the stop taxonomy. */
async function act(
  deps: GateDeps,
  ctx: HandlerContext,
  decision: GateDecision,
  on: ActOn,
): Promise<StageOutcome> {
  const { threadKey, head } = on;
  const gateJob = stepJob("run.merge", threadKey, head);
  // Anything but a quiet stop moves the thread on: a wait left behind would be a second state.
  const quiet = decision.kind === "park" || decision.kind === "wait" || decision.kind === "skip";
  const limited = decision.kind !== "merge" && decision.blocker.retryAt !== undefined;
  if (!quiet && decision.kind !== "retry" && !limited) await deps.waits.clear(threadKey);
  if (decision.kind === "merge") {
    ctx.log.event("gate.passed", { head: decision.head, merges: on.canMerge });
    // Report mode does not wait, so a comparison that is still due is asked for here.
    const pending = on.scans["base-changes"]?.outcome === "pending";
    const ask = on.reportLostBase && pending && on.scans.ask !== null ? [on.scans.ask] : [];
    if (ask.length > 0) ctx.log.event("gate.scan-asked", { head });
    return {
      kind: "done",
      reason: "gate-pass",
      summary: "every gate condition holds",
      followUps: [...(on.canMerge ? [executeJob(threadKey, decision.head)] : []), ...ask],
    };
  }
  const { blocker } = decision;
  ctx.log.event("gate.blocked", { head, reason: blocker.reason, stop: decision.kind });
  deps.metrics.inc("hail_gate_blocks_total", { reason: blocker.reason });
  const done = (summary: string, followUps: readonly NewJob[] = []): StageOutcome => ({
    kind: "done",
    reason: blocker.reason,
    summary,
    blockers: decision.blockers.map((b) => ({ id: b.predicate, detail: b.reason })),
    followUps,
  });
  const refuse = (notice: Notice): StageOutcome =>
    done(`stopped: ${notice.reason}`, [stopJob(on.notice(notice))]);
  const park = async (reason: string, expiresAt: Date, atLimit = false): Promise<void> => {
    // Never extend: the wait already on record for this head and reason keeps its earlier expiry.
    const known = (await deps.waits.list(threadKey)).find(
      (wait) => wait.head === head && wait.reason === reason,
    )?.expiresAt;
    const earliest = known != null && known < expiresAt ? known : expiresAt;
    const resume = {
      onExpiry: "resume",
      followUp: { kind: gateJob.kind, payload: gateJob.payload },
    } as const;
    // At a limit only a person helps: looking again would only park it again.
    const options = atLimit ? ({ onExpiry: "notice" } as const) : resume;
    await deps.waits.wait(threadKey, head, reason, triggersFor(reason), earliest, options);
  };

  switch (decision.kind) {
    case "skip":
      return { kind: "ignored", reason: blocker.reason, summary: blocker.message };
    case "retry":
      throw new UndecidedError(`gate: ${blocker.reason}`, {
        condition: blocker.predicate,
        reason: blocker.reason,
      });
    case "refuse": {
      // Nothing is left to pay for, and the other merger goes on: a notice would only stop people.
      if (on.mergedElsewhere && decision.blockers.every(isBudget)) {
        return done(`stopped: ${blocker.reason}, and nothing else is missing`);
      }
      // That the scans of this head did not finish is one stop, whichever scan it is and however it showed.
      if (on.scanStopTold) return done(`stopped: ${blocker.reason}, already told`);
      if (
        blocker.reason === `${APPROVALS_MISSING}-expired` &&
        (await on.noticeStands(APPROVALS_MISSING))
      ) {
        // The end of a wait that was announced when it began: one stop, one notice.
        return done(`stopped: ${blocker.reason}, already told`);
      }
      return refuse(gateBlockedNotice(on, decision.blockers));
    }
    case "park":
    case "wait": {
      if (blocker.retryAt !== undefined) {
        throw new RateLimitedError(`gate: ${blocker.reason}`, blocker.retryAt);
      }
      // The gate bounds every quiet stop; one without an expiry is not trusted to end.
      if (blocker.expiresAt === undefined)
        return refuse(gateBlockedNotice(on, [unbounded(blocker)]));
      // A park is taken up again at its next look, a wait by its own job. The limit is on record
      // (`waitSince`), so however often the gate looks, the stop still ends at the same time.
      const soonest = CHECK_WAITS.has(blocker.reason) ? on.checksLookMs : undefined;
      const look = new Date(
        deps.clock.now().getTime() + Math.min(soonest ?? PARK_LOOK_MS, PARK_LOOK_MS),
      );
      const parked = decision.kind === "park" && look < blocker.expiresAt;
      await park(blocker.reason, parked ? look : blocker.expiresAt);
      // Asked for during any quiet stop: the result is then there when the other condition holds.
      const { ask } = on.scans;
      const scan = ask === null ? [] : [ask];
      if (scan.length > 0) ctx.log.event("gate.scan-asked", { head });
      if (announced(blocker.reason, on) && !(await on.noticeStands(blocker.reason))) {
        // Said once at this head; the wait above stays, so the event still wakes the gate.
        const notice = on.notice(gateBlockedNotice(on, [blocker]));
        return done(`parked: ${blocker.reason}`, [...scan, stopJob(notice)]);
      }
      if (decision.kind === "park") {
        const missing = onlyApprovalsMissing(decision.blockers, on.scans);
        if (missing !== null) await on.askForApproval(missing);
        return done(`parked: ${blocker.reason}`, scan);
      }
      if (awaitsScan(blocker)) {
        // The scan wakes the gate. A key of its own keeps this look from holding that job back.
        const look = { ...gateJob, dedupeKey: `${gateJob.dedupeKey}${OVERDUE_LOOK}` };
        const overdue = { ...look, availableAt: blocker.expiresAt };
        return done(`waiting: ${blocker.reason}`, [...scan, overdue]);
      }
      const now = deps.clock.now().getTime();
      const soon = blocker.reason === NEW_COMMENTS ? COMMENT_LOOK_MS : WAIT_RETRY_MS;
      const again = new Date(Math.min(now + soon, blocker.expiresAt.getTime()));
      return done(`waiting: ${blocker.reason}`, [...scan, { ...gateJob, availableAt: again }]);
    }
    case "route": {
      const to = decision.routeTo;
      const step = loopStepOf(to);
      const off =
        (to === "run.internal-review" && on.stages.internal === "off") ||
        (to === "run.external-review" && on.stages.external === "off");
      if (off) {
        // The gate requires a stage the repository switched off: routing there would loop for ever.
        return refuse(
          buildNotice({
            kind: "config-invalid",
            threadKey,
            head,
            reason: "required-stage-off",
            what: "The pull request was not merged.",
            why: `${blocker.message} The gate requires a review stage that is switched off for this repository.`,
            actions: [
              "Ask the operator to switch the stage on or to stop requiring it.",
              retryAction(on),
            ],
          }),
        );
      }
      let unmeasured: boolean | undefined;
      if (step !== null) {
        const base = step === "update" ? { baseSha: await on.baseTip(), ...updateFacts(to) } : {};
        const planned = { threadKey, headSha: head, step, planning: true } as const;
        const loop = await deps.loopGovernor({ ...planned, ...base });
        if (loop.action !== "continue") {
          const kind = limitNoticeKind(loop.action);
          const notice = roundBrakeNotice(on, loop.reason, loop.detail, kind);
          if (loop.action === "stop" || loop.until <= deps.clock.now()) return refuse(notice);
          // A park at a limit waits for a person, so the person is told when it begins.
          await park(loop.reason, loop.until, true);
          on.atLimit(loop);
          return done(`parked by the loop governor: ${loop.reason}`, [stopJob(on.notice(notice))]);
        }
        unmeasured = loop.unmeasured;
      }
      const kind = skipMeasured(entryOf(to, on.stages), unmeasured);
      const next = stepJob(kind, threadKey, head);
      return done(`routed to ${kind}: ${blocker.reason}`, [
        { ...next, payload: { ...next.payload, reason: blocker.reason } },
      ]);
    }
  }
}

function unbounded(blocker: Blocker): Blocker {
  return {
    predicate: blocker.predicate,
    reason: `${blocker.reason}-expired`,
    message: `${blocker.message} That has lasted longer than the configured limit.`,
    stop: "refuse",
  };
}

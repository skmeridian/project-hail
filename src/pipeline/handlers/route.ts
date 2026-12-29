import { selfEventPreflight } from "../../core/selfEvents.js";
import type { HandlerContext, JobKind, NewJob, WaitTrigger } from "../../core/types.js";
import type { PullRequest } from "../../forge/types.js";
import { threadKeyFor } from "../../forge/types.js";
import { limitNoticeKind } from "../limits/verdict.js";
import type { OutcomeWithFollowUps } from "../../core/followUps.js";
import { bodyHolds } from "../trust.js";
import { buildLookJob } from "./buildLook.js";

import {
  baseTipOf,
  consentBlockers,
  ignore,
  isOutcome,
  noticeJob,
  otherLiveJobs,
  readPr,
  scopeOf,
  queuedNow,
} from "./common.js";
import type { Scope } from "./common.js";
import { coverageOf, WORK_KINDS } from "./carried.js";
import type { HandlerDeps, OptInTime } from "./deps.js";
import { leaveLine, wakeBehind } from "./mergeTurn.js";
import { ConsentWithdrawnError, requireConsent } from "./post.js";
import { mentionAgain } from "./postNotice.js";
import type { HandlerFactory } from "./registry.js";
import { noteBase } from "./baseSeen.js";
import { arriveAtHead } from "./commandTime.js";
import { descriptionHold } from "./holds.js";
import { requestsThatStart } from "./requestStart.js";
import { isExecuteJob, lookForGate } from "./gate.js";
import { publishes } from "./queueCheck.js";
import { lookAtQueueNow, plannedLook, wakeLook } from "./queueHold.js";
import { lookAtClearNow, withdrawReviewCheck } from "./reviewCheck.js";
import { lookAtReviewCheck, REVIEW_LOOK_MS } from "./reviewLook.js";
import { firstStage, loopStepOf, skipMeasured, stepJob, updateFacts } from "./stages.js";
import { voidStops } from "./startOver.js";
import { liftStops } from "./stops.js";

/** The event kinds the router handles: everything ingest enqueues about one pull request except comments. */
export const ROUTED_KINDS = [
  "pr.opened",
  "pr.synchronize",
  "pr.reopened",
  "pr.edited",
  "pr.labeled",
  "pr.unlabeled",
  "pr.closed",
  "review",
  "check_suite",
  "workflow_run",
] as const satisfies readonly JobKind[];

/**
 * The wait triggers an event stands for, when it can wake a parked thread.
 * `manual` is a person's change to the pull request itself: marking a draft
 * ready arrives as `pr.opened` from a webhook and as `pr.edited` from polling.
 * Comments wake in the command handler (`lookAfterComment`).
 */
const TRIGGERS: Readonly<Partial<Record<JobKind, readonly WaitTrigger[]>>> = {
  review: ["review"],
  check_suite: ["checks"],
  workflow_run: ["checks"],
  "pr.labeled": ["label"],
  "pr.unlabeled": ["label"],
  "pr.opened": ["manual"],
  "pr.edited": ["consent", "manual"],
};

/**
 * Ends everything that would carry a thread forward: the pull request closed or consent is gone.
 *
 * Returns what must still run, for the caller to store with its ending: with a `head` (null when
 * it is not known), the look that takes Hail's own entry out of the merge queue, which would merge
 * after the stop.
 */
export async function standDown(
  deps: HandlerDeps,
  threadKey: string,
  reason: string,
  head?: string | null,
): Promise<NewJob[]> {
  const look = head === undefined ? [] : await lookAtQueueNow(deps, threadKey, head);
  await deps.waits.clear(threadKey);
  await deps.jobs.supersedeQueued(threadKey, reason, WORK_KINDS);
  await deps.optIns.close(threadKey);
  return [...look, ...(await leaveLine(deps, threadKey))];
}

/** The facts of an opt-in: when it began and, where the forge names one, the account id that gave it. */
export interface OptInFacts extends OptInTime {
  readonly byId?: string;
}

/**
 * When the current opt-in began, and who gave it.
 *
 * The time is the one the forge states, of the label or of the `on`, and
 * otherwise now, which `stated` tells apart. The
 * account is who applied the label, or who gave the command in force. It is
 * for the record only: consent is decided by the consent reader, so an
 * account that cannot be read is left out and stops nothing.
 */
export async function optInFacts(
  deps: HandlerDeps,
  scope: Scope,
  threadKey: string,
): Promise<OptInFacts> {
  const { consent } = scope.settings;
  const facts = (at: string | null | undefined, byId: string | undefined): OptInFacts => ({
    ...(at == null || Number.isNaN(Date.parse(at))
      ? { at: deps.clock.now().toISOString(), stated: false }
      : { at, stated: true }),
    ...(byId === undefined || byId === "" ? {} : { byId }),
  });
  try {
    if (consent.mode === "label" && scope.host.editHistory !== undefined) {
      const history = scope.host.editHistory;
      const target = { kind: "pr" as const, ...scope.pr };
      if (history.labelAppliedBy === undefined) {
        return facts(await history.labelAddedAt(target, consent.label), undefined);
      }
      const grant = await history.labelAppliedBy(target, consent.label);
      return facts(grant?.at, grant?.actor.id);
    }
    if (consent.mode === "command") {
      const { record, stale } = await deps.commandConsent.get(threadKey);
      return stale || record?.state !== "on"
        ? facts(null, undefined)
        : facts(record.at, record.byId);
    }
  } catch {
    // The later time is the stricter one: fewer comments count as commands.
  }
  return facts(null, undefined);
}

/**
 * Plans one step of a thread at `head`, subject to the loop governor.
 * Returns the follow-up jobs; a `park` writes its wait here.
 *
 * Invariants:
 * - No review or fix round is enqueued without asking the governor, so every
 *   loop is bounded by configuration. The gate is not a round and is never
 *   held back.
 * - A stop yields exactly one notice job. A park yields a wait with an
 *   expiry AND exactly one notice job, at park time, so nobody learns of a
 *   parked pull request only when the wait runs out. Once posted it is the
 *   terminal notice at this head, so the expiry of the wait posts no second
 *   one (see `noticeHandler`).
 * - `allowed` is called immediately before the wait is written and throws
 *   when the pull request may no longer be acted on.
 * - `baseTip` is read only before an update. A failed read throws, so no
 *   update is planned on facts nobody could read.
 */
export async function planStep(
  deps: HandlerDeps,
  ctx: HandlerContext,
  threadKey: string,
  head: string,
  kind: JobKind,
  allowed: () => Promise<void>,
  baseTip: () => Promise<string>,
): Promise<NewJob[]> {
  const step = loopStepOf(kind);
  let next = kind;
  if (step !== null) {
    const baseSha = step === "update" ? await baseTip() : undefined;
    const verdict = await deps.loopGovernor({
      threadKey,
      headSha: head,
      step,
      planning: true,
      ...(baseSha === undefined ? {} : { baseSha }),
      ...updateFacts(kind),
    });
    if (verdict.action !== "continue") {
      const { reason, detail } = verdict;
      const notice = noticeJob(threadKey, {
        kind: limitNoticeKind(verdict.action),
        reason,
        head,
        detail,
      });
      if (verdict.action === "park") {
        await allowed();
        await deps.waits.wait(threadKey, head, reason, ["command", "push"], verdict.until, {
          onExpiry: "notice",
        });
        ctx.log.event("route.parked", { reason, head, until: verdict.until });
      } else {
        ctx.log.event("route.stopped", { reason, head });
      }
      return [notice];
    }
    next = skipMeasured(kind, verdict.unmeasured);
  }
  ctx.log.event("route.enqueued", { next, head });
  return [stepJob(next, threadKey, head)];
}

/**
 * Routes one open pull request: the next step, unless something carries it
 * already or consent is gone. The invariants are those of {@link routeHandler}.
 * `reopened`: the caller's own job opened the opt-in, so it is a new one.
 */
export async function routeOpen(
  deps: HandlerDeps,
  ctx: HandlerContext,
  scope: Scope,
  pr: PullRequest,
  reopened = false,
): Promise<OutcomeWithFollowUps> {
  const threadKey = threadKeyFor(scope.pr, deps.forges.defaultForgeId);

  // Consent is re-read from the forge immediately before EACH state change below, not once: a
  // label removed while this job runs stops it at the next step, with the thread stood down.
  const allowed = (): Promise<void> => requireConsent(deps, scope.pr);
  try {
    return await routeConsented(deps, ctx, scope, pr, { threadKey, reopened }, allowed);
  } catch (error) {
    if (!(error instanceof ConsentWithdrawnError)) throw error;
    const followUps = [
      ...(await standDown(deps, threadKey, "no-consent", pr.headSha)),
      // A hold written in the description counts without the opt-in too.
      ...(ctx.job.kind === "pr.edited"
        ? lookAtClearNow(scope.settings, threadKey, ctx.job.id)
        : []),
    ];
    // Taking the request away answers an `off`, so that asking again starts afresh. The code host
    // does not say when a review was requested, so it has to be seen gone. A foreign commit is not
    // that: the request is still there, and lifting the stop would forget an `off` that still stands.
    if (scope.settings.consent.mode === "reviewer" && error.consent.reason === "not-opted-in") {
      await liftStops(deps, threadKey, null, { id: "", login: "" });
    }
    ctx.log.event("route.ignored", { reason: "no-consent", consent: error.consent.reason });
    return {
      kind: "ignored",
      summary: "the pull request is not opted in",
      reason: "no-consent",
      blockers: consentBlockers(error.consent.reason),
      followUps,
    };
  }
}

const isForeign = ({ blockers = [] }: OutcomeWithFollowUps): boolean =>
  blockers.some(({ id, detail }) => id === "consent" && detail === "foreign-commit");

/** The look at Hail's own check that an event about reviews or checks causes: reviews and an edited description at once, checks gathered. */
function reviewLook(
  deps: HandlerDeps,
  ctx: HandlerContext,
  scope: Scope,
  threadKey: string,
): Promise<NewJob[]> {
  if (ctx.job.kind === "pr.edited") {
    return Promise.resolve(lookAtClearNow(scope.settings, threadKey, ctx.job.id));
  }
  const triggers = TRIGGERS[ctx.job.kind] ?? [];
  if (triggers.includes("review")) return lookAtReviewCheck(deps, scope, threadKey);
  if (triggers.includes("checks")) {
    return lookAtReviewCheck(deps, scope, threadKey, REVIEW_LOOK_MS);
  }
  return Promise.resolve([]);
}

/**
 * The look at a merge-queue entry that nobody follows yet: a person queued the
 * pull request after the gate had stopped, or while it waits. The queue waits
 * for Hail's own check, and whatever carries the thread does not look there.
 * Any event plans it, so a lost one is made up for by the next.
 */
async function lookAtNewEntry(
  deps: HandlerDeps,
  ctx: HandlerContext,
  scope: Scope,
  threadKey: string,
  pr: PullRequest,
): Promise<NewJob[]> {
  if (!publishes(scope)) return [];
  if ((await plannedLook(deps, threadKey)) !== undefined) return [];
  // A job that merges, or looks right now, plans the next look itself.
  const others = await otherLiveJobs(deps, ctx.job);
  if (others.some(({ kind, payload }) => kind === "run.merge" && isExecuteJob(payload))) return [];
  // Last, because it may cost a request.
  return (await queuedNow(scope.host, pr)) === true ? [lookForGate(threadKey, pr.headSha)] : [];
}

async function routeConsented(
  deps: HandlerDeps,
  ctx: HandlerContext,
  scope: Scope,
  pr: PullRequest,
  { threadKey, reopened }: { readonly threadKey: string; readonly reopened: boolean },
  allowed: () => Promise<void>,
): Promise<OutcomeWithFollowUps> {
  const head = pr.headSha;
  await allowed();
  const thread = await deps.threads.ensure(
    threadKey,
    scope.repo.slug,
    scope.pr.number,
    pr.ref.repo.id,
  );
  const closed = (await deps.optIns.get(threadKey)) === null;
  const fresh = closed || reopened;
  if (closed) {
    const { at, byId, stated } = await optInFacts(deps, scope, threadKey);
    await allowed();
    // Consent stands, so this opt-in is newer than whatever stopped the pull request before.
    await liftStops(deps, threadKey, new Date(at), { id: byId ?? "", login: "" });
    await deps.optIns.open(threadKey, at, byId, stated);
    await mentionAgain(deps, threadKey);
    // Whoever opts in starts paid work, so the log names the account, by its id.
    ctx.log.event("consent.opted-in", { by: byId ?? "unknown" });
  }
  const moved = await arriveAtHead(deps, scope, threadKey, thread.headSha, pr, allowed);
  // Another base branch is another change: the thread starts over at the same commit.
  const seen = { ...deps, verdicts: deps.agentStep.verdicts };
  let behind: readonly NewJob[] = [];
  const rebased = await noteBase(seen, scope, threadKey, pr, async (askAgain) => {
    await allowed();
    // First: the code host lets people merge on this check while the new review runs.
    if (askAgain) await withdrawReviewCheck(deps, ctx, scope, threadKey, head);
    await deps.waits.clear(threadKey);
    await voidStops(deps, threadKey, head, askAgain);
    // It is in nobody's way on the former branch. Before the change is on record, so that a crash repeats it.
    behind = await leaveLine(deps, threadKey);
  });
  // Recorded at the first sight, so that it outlives its line. A hold only stops.
  await descriptionHold(deps, scope, threadKey, pr);

  // A wait decided on another head is void. The store drops it (without its follow-up) when one
  // of its triggers is resumed at the current head; a wait at this head hands its follow-up over.
  // An event with no author (polled events carry none) still wakes what waits for it. Waking is
  // idempotent: the follow-up is handed over once and a duplicate finds the thread covered.
  const triggers = new Set<WaitTrigger>(TRIGGERS[ctx.job.kind]);
  if (moved) {
    triggers.add("push");
    for (const wait of await deps.waits.list(threadKey)) {
      if (wait.head !== head) wait.resumeOn.forEach((trigger) => triggers.add(trigger));
    }
  }
  let resumed = 0;
  for (const trigger of triggers) {
    await allowed();
    resumed += (await deps.waits.resume(threadKey, trigger, head)).length;
  }

  const covered = (planned: readonly NewJob[]): Promise<string> =>
    coverageOf(deps, scope, ctx.job, { threadKey, head }, planned);

  let followUps: NewJob[] = [];
  const before = await covered([]);
  // A new head, a new base or a new opt-in always starts the loop; otherwise only a thread nothing carries.
  if (moved || fresh || rebased || before === "uncovered") {
    const stage = firstStage(deps.stages(scope.repo));
    followUps = await planStep(deps, ctx, threadKey, head, stage, allowed, () =>
      baseTipOf(scope, pr),
    );
  }
  // A hold written or a review given while the pull request sits in the merge queue: look now, whatever else follows.
  const held = bodyHolds(pr.body, scope.settings.holdMarkers).length > 0;
  if (ctx.job.kind === "review" || held) {
    followUps = [...followUps, ...(await lookAtQueueNow(deps, threadKey, head))];
  }
  // The queue's commit was built for the earlier base: what Hail said there goes back now.
  if (rebased) followUps = [...followUps, ...(await wakeLook(deps, threadKey))];
  if (ctx.job.kind === "review" && followUps.length === 0) {
    // A request may start the fixer. The gate decides that, unless a job of the thread leads there anyway.
    const idle = (await otherLiveJobs(deps, ctx.job)).length === 0;
    if (idle && (await requestsThatStart(deps, scope, threadKey, pr)).length > 0) {
      followUps = [stepJob("run.merge", threadKey, head)];
    }
  }
  const state = await covered(followUps);
  // Jobs of other pull requests: added only now, because they do not carry this one.
  if (rebased) followUps = [...followUps, ...behind];
  if (held) followUps = [...followUps, ...(await leaveLine(deps, threadKey))];
  // A branch pushed back to an earlier commit finds the answer that was given there.
  if (moved && ctx.job.kind !== "pr.edited") {
    followUps = [...followUps, ...lookAtClearNow(scope.settings, threadKey, ctx.job.id)];
  }
  // The one in front may change other files now, so those behind it look again.
  const { mergeLine } = deps.mergeStep;
  if (moved && mergeLine !== undefined) {
    await mergeLine.forgetPaths(threadKey);
    followUps = [...followUps, ...(await wakeBehind(mergeLine, threadKey))];
  }
  if (state === "uncovered") {
    // Every opted-in open pull request is carried by a job, a wait with an expiry or a terminal notice.
    throw new Error("routing left an opted-in pull request with no job, wait or notice");
  }
  const entry = await lookAtNewEntry(deps, ctx, scope, threadKey, pr);
  // The follow-ups are stored with this job's ending: the last look before they exist.
  await allowed();
  ctx.log.event("route.done", { head, state, moved, fresh, rebased, resumed });
  return {
    kind: "done",
    summary:
      followUps.length > 0 ? `enqueued ${followUps[0]?.kind ?? ""}` : `carried by a ${state}`,
    reason: state,
    // Beside whatever carries the thread: an answer can come after the reviews had passed.
    followUps: [...followUps, ...entry, ...(await reviewLook(deps, ctx, scope, threadKey))],
  };
}

/**
 * The router: turns an event about a pull request into the next step.
 *
 * Invariants:
 * - Ownership comes first: nothing is read from the forge and nothing is
 *   written for a repository this installation does not own (`mayAct`,
 *   deny when it cannot answer).
 * - An event the bot's own account caused is dropped, judged by account id.
 *   An event that names no author (a polled one) is routed like any other:
 *   routing re-derives everything from the forge and is idempotent.
 * - Consent is re-read from the forge immediately before every state change
 *   (thread row, opt-in record, head, each wait, the enqueue) and fails
 *   closed: withdrawn consent stands the thread down at that point, and an
 *   unreadable answer enqueues nothing and the job is retried.
 * - The head is the one the forge reports now, never the payload's.
 * - After routing, an opted-in open pull request is in exactly one state:
 *   a job, a wait with an expiry, or a terminal notice at its head. The
 *   handler asserts it and fails loudly rather than leave a thread stranded.
 * - A duplicated or late event is harmless: it finds the thread covered and
 *   enqueues nothing.
 */
export const routeHandler: HandlerFactory = (deps) => async (ctx) => {
  const scope = await scopeOf(deps, ctx, "route.ignored");
  if (isOutcome(scope)) return scope;
  const self = selfEventPreflight(() => deps.self(scope.repo.forgeId))(ctx);
  if (self !== null) {
    ctx.log.event("route.ignored", { reason: self.reason });
    return self;
  }
  const pr = await readPr(scope);
  if (pr === null)
    return ignore(ctx, "route.ignored", "pr-gone", "the pull request no longer exists");
  if (pr.state !== "open") {
    const threadKey = threadKeyFor(scope.pr, deps.forges.defaultForgeId);
    const followUps = await standDown(deps, threadKey, "pr-closed");
    await deps.threads.setClosed(threadKey, true);
    ctx.log.event("route.closed", { state: pr.state });
    // No job removes files: a job releases what it made when it ends, and what a crashed worker
    // left can only be removed on its own host, by the cleaning pass there.
    return {
      ...{ kind: "done", summary: `the pull request is ${pr.state}`, reason: "pr-closed" },
      followUps: [...followUps, ...(await issueLooks(deps, scope))],
    };
  }
  await deps.threads.setClosed(threadKeyFor(scope.pr, deps.forges.defaultForgeId), false);
  const routed = await routeOpen(deps, ctx, scope, pr);
  // A change by somebody else is said by the look at the issue: this job may write nothing.
  if (ctx.job.kind !== "pr.reopened" && !isForeign(routed)) return routed;
  const looks = await issueLooks(deps, scope);
  return { ...routed, followUps: [...(routed.followUps ?? []), ...looks] };
};

/**
 * The look at the issue that this pull request was built for, if Hail built
 * it. It only makes the regular look come sooner: it carries no news, reads
 * everything itself, and is harmless when it comes twice or late.
 */
async function issueLooks(deps: HandlerDeps, { host, repo, pr }: Scope): Promise<NewJob[]> {
  const { planning } = deps.agentStep;
  const rows = (await planning?.items.byPullNumber(repo.forgeId, pr.number)) ?? [];
  if (rows.length === 0) return [];
  // The number exists in every repository, and a name can pass to another one.
  const repoId = await host.repo.stableId?.(repo);
  return rows
    .filter((row) => row.repoId === repoId)
    .map(({ issue }) => buildLookJob(repo, repoId ?? "", issue, deps.forges.defaultForgeId));
}

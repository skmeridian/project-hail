import { assertCoverage } from "../../core/coverage.js";
import { selfEventPreflight } from "../../core/selfEvents.js";
import { TransientError } from "../../core/types.js";
import type { HandlerContext, Job, JobKind, NewJob, WaitTrigger } from "../../core/types.js";
import type { PullRequest } from "../../forge/types.js";
import { threadKeyFor } from "../../forge/types.js";
import { limitNoticeKind } from "../limits/verdict.js";
import { INFORMATIONAL_NOTICES } from "../notices.js";
import type { OutcomeWithFollowUps } from "../../core/followUps.js";
import { bodyHolds } from "../trust.js";

import {
  baseTipOf,
  ignore,
  isOutcome,
  noticeJob,
  otherLiveJobs,
  readPr,
  scopeOf,
} from "./common.js";
import { TERMINAL_NOTICE_EFFECT } from "./common.js";
import type { Scope } from "./common.js";
import type { HandlerDeps } from "./deps.js";
import { isDone } from "./effect.js";
import { ConsentWithdrawnError, requireConsent } from "./post.js";
import type { HandlerFactory } from "./registry.js";
import { forgetHead, noteHead } from "./commandTime.js";
import { descriptionHold } from "./holds.js";
import { lookAtQueueNow } from "./queueHold.js";
import { lookAtReviewCheck, REVIEW_LOOK_MS } from "./reviewLook.js";
import {
  firstStage,
  loopStepOf,
  skipMeasured,
  stepJob,
  updateFacts,
  OVERDUE_LOOK,
} from "./stages.js";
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

/** Agent job kinds ended when a pull request closes or loses consent. */
export const WORK_KINDS: readonly JobKind[] = [
  "run.internal-review",
  "run.fixer",
  "run.external-review",
  "run.measure",
  "run.scan",
  "run.merge",
  "run.resolve-conflict",
  "run.update-branch",
];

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
  return look;
}

/**
 * Whether a queued or claimed job is a step of the loop, so that nothing has
 * to be planned beside it. Pure.
 *
 * Invariant: only a job that itself leaves the thread with a job, a wait or a
 * notice counts. A comment or an event does not: it can end without planning
 * anything, and whoever relied on it would leave the thread to nobody.
 */
export function isLoopStep(job: Pick<Job, "kind" | "dedupeKey">): boolean {
  return WORK_KINDS.includes(job.kind) && !job.dedupeKey.endsWith(OVERDUE_LOOK);
}

/** Whether a queued or claimed job carries the thread: a step, the gate's late look, or the notice of a stop. Pure. */
function carries(job: Pick<Job, "kind" | "payload">): boolean {
  if (job.kind !== "run.notice") return WORK_KINDS.includes(job.kind);
  const kind = job.payload["notice"];
  return !INFORMATIONAL_NOTICES.some((informational) => informational === kind);
}

/** The facts of an opt-in: when it began and, where the forge names one, the account id that gave it. */
export interface OptInFacts {
  readonly at: string;
  readonly byId?: string;
}

/**
 * When the current opt-in began, and who gave it.
 *
 * The time is the forge's label time where it has one, otherwise now. The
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
    at: at == null || Number.isNaN(Date.parse(at)) ? deps.clock.now().toISOString() : at,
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
      return facts(null, stale || record?.state !== "on" ? undefined : record.byId);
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

async function routeOpen(
  deps: HandlerDeps,
  ctx: HandlerContext,
  scope: Scope,
  pr: PullRequest,
): Promise<OutcomeWithFollowUps> {
  const threadKey = threadKeyFor(scope.pr, deps.forges.defaultForgeId);

  // Consent is re-read from the forge immediately before EACH state change below, not once: a
  // label removed while this job runs stops it at the next step, with the thread stood down.
  const allowed = (): Promise<void> => requireConsent(deps, scope.pr);
  try {
    return await routeConsented(deps, ctx, scope, pr, threadKey, allowed);
  } catch (error) {
    if (!(error instanceof ConsentWithdrawnError)) throw error;
    const followUps = await standDown(deps, threadKey, "no-consent", pr.headSha);
    // Taking the request away answers an `off`, so that asking again starts afresh. The code host
    // does not say when a review was requested, so it has to be seen gone.
    if (scope.settings.consent.mode === "reviewer" && error.consent.reason === "not-opted-in") {
      await liftStops(deps, threadKey, null, { id: "", login: "" });
    }
    ctx.log.event("route.ignored", { reason: "no-consent", consent: error.consent.reason });
    return {
      kind: "ignored",
      summary: "the pull request is not opted in",
      reason: "no-consent",
      blockers: [{ id: "consent", detail: error.consent.reason }],
      followUps,
    };
  }
}

/** The look at Hail's own check that an event about reviews or checks causes: reviews at once, checks gathered. */
function reviewLook(
  deps: HandlerDeps,
  ctx: HandlerContext,
  scope: Scope,
  threadKey: string,
): Promise<NewJob[]> {
  const triggers = TRIGGERS[ctx.job.kind] ?? [];
  if (triggers.includes("review")) return lookAtReviewCheck(deps, scope, threadKey);
  if (triggers.includes("checks")) {
    return lookAtReviewCheck(deps, scope, threadKey, REVIEW_LOOK_MS);
  }
  return Promise.resolve([]);
}

async function routeConsented(
  deps: HandlerDeps,
  ctx: HandlerContext,
  scope: Scope,
  pr: PullRequest,
  threadKey: string,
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
  const fresh = (await deps.optIns.get(threadKey)) === null;
  if (fresh) {
    const { at, byId } = await optInFacts(deps, scope, threadKey);
    await allowed();
    // Consent stands, so this opt-in is newer than whatever stopped the pull request before.
    await liftStops(deps, threadKey, new Date(at), { id: byId ?? "", login: "" });
    await deps.optIns.open(threadKey, at, byId);
  }
  const moved = thread.headSha !== head;
  if (moved) {
    await allowed();
    await forgetHead(deps, threadKey, head);
    if (!(await deps.threads.setHead(threadKey, head, thread.headSha))) {
      throw new TransientError("the recorded head changed while routing");
    }
  }
  // A command given later can then be placed after this head.
  await noteHead(deps, scope, threadKey, pr, allowed);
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

  const covered = async (planned: readonly NewJob[]): Promise<string> => {
    const jobs = [
      ...(await otherLiveJobs(deps, ctx.job)).filter(carries),
      ...planned.map(() => ({ threadKey, state: "queued" as const })),
    ];
    const terminal = await isDone(deps, scope, {
      threadKey,
      kind: TERMINAL_NOTICE_EFFECT,
      key: head,
      head,
    });
    const report = assertCoverage({
      threads: [{ threadKey, head }],
      jobs,
      waits: await deps.waits.list(threadKey),
      notices: terminal ? [{ threadKey, head, terminal: true }] : [],
      now: deps.clock.now(),
    });
    return report.threads[0]?.state ?? "uncovered";
  };

  let followUps: NewJob[] = [];
  const before = await covered([]);
  // A new head or a new opt-in always starts the loop; otherwise only a thread nothing carries.
  if (moved || fresh || before === "uncovered") {
    const stage = firstStage(deps.stages(scope.repo));
    followUps = await planStep(deps, ctx, threadKey, head, stage, allowed, () =>
      baseTipOf(scope, pr),
    );
  }
  // A hold written while the pull request sits in the merge queue: take it out now, whatever else follows.
  if (bodyHolds(pr.body, scope.settings.holdMarker).length > 0) {
    followUps = [...followUps, ...(await lookAtQueueNow(deps, threadKey, head))];
  }
  const state = await covered(followUps);
  if (state === "uncovered") {
    // Every opted-in open pull request is carried by a job, a wait with an expiry or a terminal notice.
    throw new Error("routing left an opted-in pull request with no job, wait or notice");
  }
  // The follow-ups are stored with this job's ending: the last look before they exist.
  await allowed();
  ctx.log.event("route.done", { head, state, moved, fresh, resumed });
  return {
    kind: "done",
    summary:
      followUps.length > 0 ? `enqueued ${followUps[0]?.kind ?? ""}` : `carried by a ${state}`,
    reason: state,
    // Beside whatever carries the thread: an answer can come after the reviews had passed.
    followUps: [...followUps, ...(await reviewLook(deps, ctx, scope, threadKey))],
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
    await standDown(deps, threadKey, "pr-closed");
    await deps.threads.setClosed(threadKey, true);
    ctx.log.event("route.closed", { state: pr.state });
    const cleanup: NewJob = {
      kind: "run.cleanup-workspace",
      threadKey,
      dedupeKey: `${threadKey}:run.cleanup-workspace`,
      payload: {},
    };
    const outcome: OutcomeWithFollowUps = {
      kind: "done",
      summary: `the pull request is ${pr.state}`,
      reason: "pr-closed",
      followUps: [cleanup],
    };
    return outcome;
  }
  await deps.threads.setClosed(threadKeyFor(scope.pr, deps.forges.defaultForgeId), false);
  return routeOpen(deps, ctx, scope, pr);
};

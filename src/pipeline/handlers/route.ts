import { assertCoverage } from "../../core/coverage.js";
import { isSelfCaused, SELF_EVENT_REASON } from "../../core/selfEvents.js";
import { RateLimitedError, TransientError } from "../../core/types.js";
import type { HandlerContext, JobKind, NewJob, WaitTrigger } from "../../core/types.js";
import type { PullRequest } from "../../forge/types.js";
import { threadKeyFor } from "../../forge/types.js";
import type { OutcomeWithFollowUps } from "../../core/followUps.js";

import { ignore, isOutcome, noticeJob, otherLiveJobs, prOf, readPr, scopeOf } from "./common.js";
import { TERMINAL_NOTICE_EFFECT } from "./common.js";
import type { Scope } from "./common.js";
import type { HandlerDeps, LoopState } from "./deps.js";
import type { HandlerFactory } from "./registry.js";
import { firstStage, stepJob } from "./stages.js";
import type { StageKind } from "./stages.js";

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
const WORK_KINDS: readonly JobKind[] = [
  "run.internal-review",
  "run.fixer",
  "run.external-review",
  "run.merge",
  "run.resolve-conflict",
  "run.update-branch",
];

/** The wait trigger an event stands for, when it can wake a parked thread. */
const TRIGGERS: Readonly<Partial<Record<JobKind, WaitTrigger>>> = {
  review: "review",
  check_suite: "checks",
  workflow_run: "checks",
  "pr.labeled": "label",
  "pr.unlabeled": "label",
  "pr.edited": "consent",
};

const STEP_OF: Readonly<Record<StageKind, LoopState["step"] | null>> = {
  "run.internal-review": "internal-review",
  "run.external-review": "external-review",
  "run.merge": null,
};

/** Ends everything that would carry a thread forward: the pull request closed or consent is gone. */
async function standDown(deps: HandlerDeps, threadKey: string, reason: string): Promise<void> {
  await deps.waits.clear(threadKey);
  await deps.jobs.supersedeQueued(threadKey, reason, WORK_KINDS);
  await deps.optIns.close(threadKey);
}

/** When the current opt-in began: the forge's label time where it has one, otherwise now. */
async function optInTime(deps: HandlerDeps, scope: Scope): Promise<string> {
  const { consent } = scope.settings;
  if (consent.mode === "label" && scope.host.editHistory !== undefined) {
    try {
      const at = await scope.host.editHistory.labelAddedAt(
        { kind: "pr", ...scope.pr },
        consent.label,
      );
      if (at !== null && !Number.isNaN(Date.parse(at))) return at;
    } catch {
      // The later time is the stricter one: fewer comments count as commands.
    }
  }
  return deps.clock.now().toISOString();
}

/**
 * Plans the step that moves a thread on at `head`: the first enabled stage,
 * subject to the loop governor. Returns the follow-up jobs; a `park` writes
 * its wait (with an expiry) here.
 */
export async function planNextStep(
  deps: HandlerDeps,
  ctx: HandlerContext,
  scope: Scope,
  threadKey: string,
  head: string,
  cycle: number,
): Promise<NewJob[]> {
  const stage = firstStage(deps.stages(scope.repo));
  const step = STEP_OF[stage];
  if (step !== null) {
    const verdict = await deps.loopGovernor({ threadKey, head, step, cycle });
    if (verdict.action === "stop") {
      ctx.log.event("route.stopped", { reason: verdict.reason, head });
      const { reason, detail } = verdict;
      return [noticeJob(threadKey, { kind: "fix-failed", reason, head, detail })];
    }
    if (verdict.action === "park") {
      ctx.log.event("route.parked", { reason: verdict.reason, head, until: verdict.until });
      await deps.waits.wait(threadKey, head, verdict.reason, ["command", "push"], verdict.until, {
        onExpiry: "notice",
      });
      return [];
    }
  }
  ctx.log.event("route.enqueued", { next: stage, head });
  return [stepJob(stage, threadKey, head)];
}

async function routeOpen(
  deps: HandlerDeps,
  ctx: HandlerContext,
  scope: Scope,
  pr: PullRequest,
): Promise<OutcomeWithFollowUps> {
  const threadKey = threadKeyFor(scope.pr, deps.forges.defaultForgeId);
  const head = pr.headSha;

  // Consent is read fresh here, immediately before the only side effects this job has.
  const consent = await deps.readConsent(scope.pr);
  if (consent.reason === "rate-limited" && consent.retryAt !== undefined) {
    throw new RateLimitedError("consent could not be read: rate limited", consent.retryAt);
  }
  if (consent.reason === "unreadable" || consent.reason === "rate-limited") {
    // Fail closed: nothing is enqueued. Retried, so a blip does not strand the thread.
    throw new TransientError(`consent could not be read (${consent.detail ?? "unreadable"})`);
  }
  if (!consent.granted) {
    await standDown(deps, threadKey, "no-consent");
    ctx.log.event("route.ignored", { reason: "no-consent", consent: consent.reason });
    return {
      kind: "ignored",
      summary: "the pull request is not opted in",
      reason: "no-consent",
      blockers: [{ id: "consent", detail: consent.reason }],
    };
  }

  const thread = await deps.threads.ensure(
    threadKey,
    scope.repo.slug,
    scope.pr.number,
    pr.ref.repo.id,
  );
  const fresh = (await deps.optIns.get(threadKey)) === null;
  if (fresh) await deps.optIns.open(threadKey, await optInTime(deps, scope));
  const moved = thread.headSha !== head;
  if (moved && !(await deps.threads.setHead(threadKey, head, thread.headSha))) {
    throw new TransientError("the recorded head changed while routing");
  }

  // A wait decided on another head is void. The store drops it (without its follow-up) when one
  // of its triggers is resumed at the current head; a wait at this head hands its follow-up over.
  const triggers = new Set<WaitTrigger>();
  const own = TRIGGERS[ctx.job.kind];
  if (own !== undefined) triggers.add(own);
  if (moved) {
    triggers.add("push");
    for (const wait of await deps.waits.list(threadKey)) {
      if (wait.head !== head) wait.resumeOn.forEach((trigger) => triggers.add(trigger));
    }
  }
  let resumed = 0;
  for (const trigger of triggers) {
    resumed += (await deps.waits.resume(threadKey, trigger, head)).length;
  }

  const covered = async (planned: readonly NewJob[]): Promise<string> => {
    const jobs = [
      ...(await otherLiveJobs(deps, ctx.job)),
      ...planned.map(() => ({ threadKey, state: "queued" as const })),
    ];
    const terminal = await deps.effects.has(threadKey, TERMINAL_NOTICE_EFFECT, head);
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
    followUps = await planNextStep(deps, ctx, scope, threadKey, head, thread.cycle);
  }
  const state = await covered(followUps);
  if (state === "uncovered") {
    // Every opted-in open pull request is carried by a job, a wait with an expiry or a terminal notice.
    throw new Error("routing left an opted-in pull request with no job, wait or notice");
  }
  ctx.log.event("route.done", { head, state, moved, fresh, resumed });
  return {
    kind: "done",
    summary:
      followUps.length > 0 ? `enqueued ${followUps[0]?.kind ?? ""}` : `carried by a ${state}`,
    reason: state,
    followUps,
  };
}

/**
 * The router: turns an event about a pull request into the next step.
 *
 * Invariants:
 * - An event the bot's own account caused is dropped, judged by account id
 *   where both sides have one. The hint can only make Hail do less.
 * - Nothing is read from the forge for a repository this installation does
 *   not own (`mayAct`, deny when it cannot answer).
 * - Consent is re-read from the forge on every event and fails closed: an
 *   unreadable answer enqueues nothing and the job is retried.
 * - The head is the one the forge reports now, never the payload's.
 * - After routing, an opted-in open pull request is in exactly one state:
 *   a job, a wait with an expiry, or a terminal notice at its head. The
 *   handler asserts it and fails loudly rather than leave a thread stranded.
 * - A duplicated or late event is harmless: it finds the thread covered and
 *   enqueues nothing.
 */
export const routeHandler: HandlerFactory = (deps) => async (ctx) => {
  const forgeId = prOf(deps, ctx.job)?.repo.forgeId ?? deps.forges.defaultForgeId;
  if (isSelfCaused(ctx.job, deps.self(forgeId))) {
    return ignore(
      ctx,
      "route.ignored",
      SELF_EVENT_REASON,
      "the event was caused by the bot's own write",
    );
  }
  const scope = await scopeOf(deps, ctx, "route.ignored");
  if (isOutcome(scope)) return scope;
  const pr = await readPr(scope);
  if (pr === null)
    return ignore(ctx, "route.ignored", "pr-gone", "the pull request no longer exists");
  if (pr.state !== "open") {
    const threadKey = threadKeyFor(scope.pr, deps.forges.defaultForgeId);
    await standDown(deps, threadKey, "pr-closed");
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
  return routeOpen(deps, ctx, scope, pr);
};

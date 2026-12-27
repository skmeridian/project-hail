import { askedOnce } from "../../authz/roleReader.js";
import type { OutcomeWithFollowUps } from "../../core/followUps.js";
import { RunnersPausedError, isLeaseNotHeld } from "../../core/types.js";
import type { HandlerContext, JobKind, NewJob, TimerHandle } from "../../core/types.js";
import { RateLimited } from "../../forge/types.js";
import type { PrRef } from "../../forge/types.js";
import { deriveCommandConsent, refreshCommandConsent, withCommanders } from "../consent/index.js";
import type { ConsentDecision, StandingOff } from "../consent/index.js";

import { isOutcome, ownershipLost, prOf, scopeOf } from "./common.js";
import type { HandlerDeps, RepoSettings } from "./deps.js";
import { commentJob } from "./newComments.js";
import { endAfterOff, noteOptedIn, recordOff, saidIn } from "./offCommand.js";
import type { OffAct } from "./offCommand.js";
import { ConsentWithdrawnError, OffFoundError } from "./post.js";
import type { HandlerFactory } from "./registry.js";
import { withoutConsent } from "./shared.js";
import { unansweredOffs } from "./stops.js";
import type { DueStop } from "./stops.js";

/** How often it is asked whether a run may go on. */
export const RUN_LOOK_MS = 10_000;
/** How often consent is read again while no event about it arrived: an event can get lost. */
export const CONSENT_LOOK_MS = 5 * 60_000;
/** How soon consent is read again after it could not be read. */
export const CONSENT_RETRY_MS = 60_000;

/** Why a run is ended, and what becomes of its job. */
export interface RunStop {
  /** A stable code for the log: why, such as `consent-withdrawn`. */
  readonly reason: string;
  /** For the log too: what was read about consent, when that is the reason. */
  readonly consent?: ConsentDecision["reason"];
  /**
   * What the step ends with, as if it had failed there. Its class decides about
   * the job: `RunnersPausedError` puts it back without spending an attempt, a
   * {@link ConsentWithdrawnError} ends it quietly.
   */
  readonly error: Error;
}

/** Asks once whether the run may go on: null when it may. */
export type RunCheck = () => Promise<RunStop | null>;

/** Builds the check for one job, so that it may remember what it saw during that job. */
export type RunCheckFactory = (deps: HandlerDeps, ctx: HandlerContext) => RunCheck;

/** The events after which consent may be gone. */
const CONSENT_EVENTS: readonly JobKind[] = ["comment", "pr.edited", "pr.labeled", "pr.unlabeled"];

/**
 * Reads consent as the code host has it now, and in the whole list of comments
 * every `off` that nobody acted on. It does not rely on what an earlier event
 * left in the store.
 *
 * Invariant: the store is written only when the comments no longer opt in, or
 * opt in again after a look that wrote down that they do not, and then from
 * the list that was just read. A refresh marks the store as stale
 * first; one that failed here, with no event queued to repeat it, would leave
 * consent closed for everybody after this look. So who may opt in by role is
 * asked before that, and the refresh works with those answers.
 */
async function consentNow(
  deps: HandlerDeps,
  settings: RepoSettings,
  pr: PrRef,
  threadKey: string,
): Promise<{
  readonly consent: ConsentDecision;
  readonly offs: Awaited<ReturnType<typeof unansweredOffs>>;
}> {
  const { consent: policy, consentContext, optInByRole } = settings;
  const { comments } = deps.forges.get(pr.repo.forgeId);
  const permissions = askedOnce(deps.permissions(pr.repo.forgeId));
  const listed = await comments.list({ kind: "pr", ...pr });
  const about = { repo: pr.repo, pr, settings, permissions };
  const offs = await unansweredOffs(deps, about, threadKey, listed);
  if (policy.mode === "command") {
    const { record: before } = await deps.commandConsent.get(threadKey);
    const ctx = await withCommanders(consentContext, optInByRole, policy, pr, listed, before);
    const { record: found } = deriveCommandConsent(policy, threadKey, listed, ctx);
    if (found?.state !== "on" || before?.state !== "on") {
      await refreshCommandConsent(
        {
          ...{ ...ctx, policy, store: deps.commandConsent },
          listComments: () => Promise.resolve(listed),
          threadKeyOf: () => threadKey,
        },
        pr,
      );
    }
  }
  return { consent: await deps.readConsent(pr), offs };
}

/** The end of a step because of an `off` nobody acted on, which is put on record first. */
async function offFound(
  deps: HandlerDeps,
  ctx: HandlerContext,
  pr: PrRef,
  off: DueStop | StandingOff,
  consent: ConsentDecision,
): Promise<OffFoundError> {
  const { threadKey } = ctx.job;
  const stopped = { ...consent, granted: false, reason: "opted-out" } as const;
  const job = commentJob({ repo: pr.repo }, threadKey, off.comment);
  // Before the run ends: by then the comment may be gone.
  const act = await noteOff(deps, ctx, threadKey, off, job);
  return new OffFoundError(stopped, act, job);
}

/**
 * Ends a step when a comment says `off` and nobody acted on it, as a run is
 * ended. The caller is wrapped by {@link stoppableStep}, which answers in this
 * job, or by {@link followOff}, which leaves the comment's job to answer.
 *
 * @returns consent as it was read after the comments
 * @throws when there is one, and when the comments or its author's role cannot be read
 */
export async function endOnOff(
  deps: HandlerDeps,
  ctx: HandlerContext,
  { settings, pr }: { readonly settings: RepoSettings; readonly pr: PrRef },
  threadKey: string,
): Promise<ConsentDecision> {
  const { consent, offs } = await consentNow(deps, settings, pr, threadKey);
  const off = offs.find(({ unsure }) => !unsure);
  if (off !== undefined) throw await offFound(deps, ctx, pr, off, consent);
  if (offs.length === 0) return consent;
  // Whether it counts is for the job of the comment, so this one steps back behind it.
  const retryAt = new Date(ctx.clock.now().getTime() + CONSENT_RETRY_MS);
  throw new RunnersPausedError("a comment says off", retryAt);
}

/** Puts an `off` that a look found on record. Null when the repository is not this installation's to act on. */
async function noteOff(
  deps: HandlerDeps,
  ctx: HandlerContext,
  threadKey: string,
  off: DueStop | StandingOff,
  again: NewJob,
): Promise<OffAct | null> {
  const scope = await scopeOf(deps, ctx, "run.look");
  if (isOutcome(scope)) return null;
  const act: OffAct = { deps, ctx, scope, threadKey, off: saidIn(off.comment), again };
  if ("decision" in off) await recordOff(act, off);
  // Consent by command keeps its own record, which the look has written.
  else await noteOptedIn(deps, threadKey, act.off.commentId, act.off.saidAt);
  return act;
}

/**
 * Ends the job of a run that an `off` ended, as the job of the comment would.
 * Where that fails, the job of the comment does it: the stop is on record.
 */
async function endByFound(
  { act, consent, job }: OffFoundError,
  ctx: HandlerContext,
): Promise<OutcomeWithFollowUps> {
  const outcome = withoutConsent(consent);
  if (act === null) return { ...outcome, followUps: [job] };
  // Consent by command keeps its own record, so there may be no stop.
  const byCommand = act.scope.settings.consent.mode === "command";
  let ended: OutcomeWithFollowUps | null;
  try {
    ended = await endAfterOff(act, { standing: byCommand, stoodDown: false });
  } catch (error) {
    if (isLeaseNotHeld(error)) throw error;
    ctx.log.event("run.off.warn", { error: error instanceof Error ? error.name : "unknown" });
    return { ...outcome, followUps: [job] };
  }
  if (ended === null) {
    // Somebody opted in again meanwhile. The run is gone, so its step goes again.
    const retryAt = new Date(ctx.clock.now().getTime() + CONSENT_RETRY_MS);
    throw new RunnersPausedError("a newer opt-in stands", retryAt);
  }
  return { ...outcome, followUps: ended.followUps ?? [] };
}

/**
 * Whether the pull request is still opted in.
 *
 * The event that says otherwise waits behind the running step, because a
 * thread has one job at a time. So the check looks at what is queued, and
 * asks the code host only when something new is there, or five minutes after
 * the last time.
 *
 * Invariants:
 * - While consent cannot be read and nothing speaks against it, the run goes
 *   on: every write of the step reads it again, and an outage throws no paid
 *   work away. When an event waits that could end it, and it could not be
 *   checked for five minutes, the run ends and its job goes back to the queue.
 * - A signal that is absent has to be absent at two looks in a row: a label
 *   that is taken off and put back at once ends nothing. An `off` is said on
 *   purpose and counts at once.
 * - An event counts as looked at only once consent was read after it. A read
 *   that failed is repeated a minute later, or when the code host allows it.
 */
export const consentCheck: RunCheckFactory = (deps, ctx) => {
  const { threadKey } = ctx.job;
  const seen = new Set<string>();
  const now = (): number => ctx.clock.now().getTime();
  let due = now() + CONSENT_LOOK_MS;
  let notBefore = 0;
  /** Consent read as gone once. */
  let doubt = false;
  /** Since when an event waits that could not be looked at. */
  let unheard: number | null = null;
  const overdue = (): RunStop | null => {
    if (unheard === null || now() - unheard < CONSENT_LOOK_MS) return null;
    const retryAt = new Date(Math.max(notBefore, now() + CONSENT_RETRY_MS));
    const error = new RunnersPausedError("consent: unreadable", retryAt);
    return { reason: "consent-unreadable", error };
  };
  return async () => {
    const pr = prOf(deps, ctx.job);
    const settings = pr === null ? null : deps.settingsFor(pr.repo);
    if (pr === null || settings === null) return null;
    const queued = await deps.jobs.list({ threadKey, states: ["queued"], kinds: CONSENT_EVENTS });
    // A later event of one comment joins the queued job and changes only what it carries.
    const news = queued
      .map((job) => `${job.id} ${JSON.stringify(job.payload)}`)
      .filter((mark) => !seen.has(mark));
    unheard = news.length === 0 ? null : (unheard ?? now());
    if (now() < notBefore) return overdue();
    if (news.length === 0 && now() < due) return null;
    // Until the read below succeeded: however it fails, it is not repeated at once.
    due = notBefore = now() + CONSENT_RETRY_MS;
    try {
      const { consent, offs } = await consentNow(deps, settings, pr, threadKey);
      if (consent.reason === "rate-limited" || consent.reason === "unreadable") {
        notBefore = Math.max(notBefore, consent.retryAt?.getTime() ?? 0);
        return overdue();
      }
      const off = offs.find(({ unsure }) => !unsure);
      if (off !== undefined) {
        const error = await offFound(deps, ctx, pr, off, consent);
        return { reason: "consent-withdrawn", consent: "opted-out", error };
      }
      news.forEach((mark) => seen.add(mark));
      notBefore = 0;
      unheard = null;
      due = now() + CONSENT_LOOK_MS;
      const first = !doubt;
      // What is left here is by an account whose role could not be read.
      doubt = !consent.granted || offs.length > 0;
      if (!doubt) return null;
      if (first && consent.reason !== "opted-out") {
        due = 0;
        return null;
      }
      if (consent.granted) {
        // Whether it counts is for the job of the comment, so this one steps back behind it.
        const retryAt = new Date(now() + CONSENT_RETRY_MS);
        return {
          reason: "off-by-unread-role",
          error: new RunnersPausedError("a comment says off", retryAt),
        };
      }
      const { reason } = consent;
      return {
        ...{ reason: "consent-withdrawn", consent: reason },
        error: new ConsentWithdrawnError(consent),
      };
    } catch (error) {
      if (error instanceof RateLimited) notBefore = Math.max(notBefore, error.resetAt.getTime());
      const stop = overdue();
      if (stop !== null) return stop;
      throw error;
    }
  };
};

/**
 * Whether the repository still has the mode the job began in. If not, the
 * answer of the agent could not be used any more. The job goes back to the
 * queue: in shadow mode it starts over, for a repository that is switched off
 * or gone the worker drops it.
 */
export const modeCheck: RunCheckFactory = (deps, ctx) => async () => {
  const pr = prOf(deps, ctx.job);
  if (pr === null || (await deps.modeHolds(pr.repo))) return null;
  return { reason: "mode-changed", error: ownershipLost() };
};

/**
 * The pull request was merged or closed while a run was watched. The result
 * does not count. {@link stoppableStep} ends the job with reason `pr-closed`.
 */
export class PullRequestClosedError extends Error {
  constructor(readonly state: "closed" | "merged") {
    super(`the pull request is ${state}`);
    this.name = "PullRequestClosedError";
  }
}

/**
 * Whether the pull request is still open. Merged or closed, nothing of the run
 * can be posted or pushed, so it ends. A draft is open.
 *
 * As with consent, the event waits behind the running step. So the check looks
 * at what is queued, and asks the code host when that event is there, then
 * once a minute while it stays, and every five minutes without one. A read
 * that fails ends nothing and is repeated after a minute.
 */
export const closedCheck: RunCheckFactory = (deps, ctx) => {
  const { threadKey } = ctx.job;
  const now = (): number => ctx.clock.now().getTime();
  let due = now() + CONSENT_LOOK_MS;
  let notBefore = 0;
  return async () => {
    const pr = prOf(deps, ctx.job);
    if (pr === null || now() < notBefore) return null;
    const waiting = await deps.jobs.list({ threadKey, states: ["queued"], kinds: ["pr.closed"] });
    if (waiting.length === 0 && now() < due) return null;
    // Until the read below succeeded: however it fails, it is not repeated at once.
    due = notBefore = now() + CONSENT_RETRY_MS;
    const { state } = await deps.forges.get(pr.repo.forgeId).prs.get(pr);
    due = now() + CONSENT_LOOK_MS;
    if (state === "open") return null;
    return { reason: "pr-closed", error: new PullRequestClosedError(state) };
  };
};

/** What is asked while an agent or a check command of a fix runs. */
export const RUN_CHECKS: readonly RunCheckFactory[] = [modeCheck, consentCheck, closedCheck];

/** How a watched run ended: what it gave back, and the stop that ended it, if one did. */
export interface Watched<T> {
  readonly value: T;
  readonly stopped: Error | null;
}

/** Runs one process under the watch. The signal is for that process and nothing else. */
export type RunWatch = <T>(work: (signal: AbortSignal) => Promise<T>) => Promise<Watched<T>>;

/**
 * Builds the watch of one job, so that a stop reaches a process while it works
 * and not only its result.
 *
 * Invariants:
 * - Only `work` gets the watched signal, and it is an agent or a check command.
 *   Whatever pushes, posts or queues keeps the job's own signal: cut off in
 *   the middle, nobody would know whether it happened. It reads consent itself.
 * - The first check that says no ends the run, which kills the whole process
 *   tree. When the run gives something back all the same, `stopped` says that
 *   it must not count; a run that throws then ends with the stop's error.
 * - A lost lease stays what it is: somebody else has the job.
 * - A check that fails ends nothing. It is asked again at the next look.
 * - Looks never overlap, and none ends anything once the run is over.
 */
export function watchRuns(
  deps: HandlerDeps,
  ctx: HandlerContext,
  checks: readonly RunCheckFactory[] = RUN_CHECKS,
): RunWatch {
  const asked = checks.map((check) => check(deps, ctx));
  return async (work) => {
    const controller = new AbortController();
    const run: { over: boolean; stopped: Error | null; timer?: TimerHandle } = {
      over: false,
      stopped: null,
    };
    const look = async (): Promise<void> => {
      for (const check of asked) {
        try {
          const stop = await check();
          if (run.over) return;
          if (stop === null) continue;
          const { error, ...why } = stop;
          run.stopped = error;
          ctx.log.event("run.stopped", why);
          controller.abort(error);
          return;
        } catch (error) {
          const name = error instanceof Error ? error.name : "unknown";
          ctx.log.event("run.look.warn", { error: name });
        }
      }
      if (!run.over) arm();
    };
    const arm = (): void => {
      run.timer = ctx.clock.setTimer(() => void look(), RUN_LOOK_MS);
    };
    arm();
    try {
      const value = await work(AbortSignal.any([ctx.signal, controller.signal]));
      return { value, stopped: run.stopped };
    } catch (error) {
      throw run.stopped === null || isLeaseNotHeld(error) ? error : run.stopped;
    } finally {
      run.over = true;
      run.timer?.cancel();
    }
  };
}

/**
 * Wraps the handler of a step. A run that lost its consent ends the job as
 * `no-consent`. A run whose pull request was merged or closed ends it as
 * `pr-closed`, with the summary the review uses when it finds that after the
 * run. Fix runs, external agent reviews and conflict runs are wrapped the
 * same way, so each ends before a push or a post.
 */
export function stoppableStep(create: HandlerFactory): HandlerFactory {
  return (deps) => {
    const handler = create(deps);
    return async (ctx) => {
      try {
        return await handler(ctx);
      } catch (error) {
        if (error instanceof OffFoundError) return endByFound(error, ctx);
        if (error instanceof PullRequestClosedError) {
          return {
            kind: "superseded",
            reason: "pr-closed",
            summary: `the pull request is ${error.state}`,
            followUps: [],
          };
        }
        if (error instanceof ConsentWithdrawnError) return withoutConsent(error.consent);
        throw error;
      }
    };
  };
}

/**
 * Wraps a handler that does not run an agent. An `off` found while it posts
 * or writes ends the job as `no-consent` and leaves the comment's own job to
 * answer, stored with this ending. An agent step uses {@link stoppableStep},
 * which answers in this job instead.
 */
export function followOff(create: HandlerFactory): HandlerFactory {
  return (deps) => {
    const handler = create(deps);
    return async (ctx) => {
      try {
        return await handler(ctx);
      } catch (error) {
        if (!(error instanceof OffFoundError)) throw error;
        return { ...withoutConsent(error.consent), followUps: [error.job] };
      }
    };
  };
}

/** What `work` gave back under the watch. Throws the stop when one ended it: its result does not count. */
export async function runWatched<T>(
  deps: HandlerDeps,
  ctx: HandlerContext,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const ran = await watchRuns(deps, ctx)(work);
  if (ran.stopped !== null) throw ran.stopped;
  return ran.value;
}

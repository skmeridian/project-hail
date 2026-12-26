import { isLeaseNotHeld } from "../../core/types.js";
import type { HandlerContext, JobKind, TimerHandle } from "../../core/types.js";
import { RateLimited } from "../../forge/types.js";
import type { PrRef } from "../../forge/types.js";
import { deriveCommandConsent, refreshCommandConsent, withCommanders } from "../consent/index.js";
import type { ConsentDecision } from "../consent/index.js";

import { ownershipLost, prOf } from "./common.js";
import type { HandlerDeps, RepoSettings } from "./deps.js";
import { ConsentWithdrawnError } from "./post.js";
import type { HandlerFactory } from "./registry.js";
import { withoutConsent } from "./shared.js";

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
 * Reads consent as the code host has it now. Under consent by command that is
 * the whole list of comments, not only what an earlier event left in the store.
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
): Promise<ConsentDecision> {
  const { consent: policy, consentContext, optInByRole } = settings;
  if (policy.mode === "command") {
    const { comments } = deps.forges.get(pr.repo.forgeId);
    const listed = await comments.list({ kind: "pr", ...pr });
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
  return deps.readConsent(pr);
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
 * - Ends a run only on consent that was read and is gone. While it cannot be
 *   read the run goes on; every write of the step reads it again.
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
  return async () => {
    const pr = prOf(deps, ctx.job);
    const settings = pr === null ? null : deps.settingsFor(pr.repo);
    if (pr === null || settings === null || now() < notBefore) return null;
    const queued = await deps.jobs.list({ threadKey, states: ["queued"], kinds: CONSENT_EVENTS });
    // A later event of one comment joins the queued job and changes only what it carries.
    const news = queued
      .map((job) => `${job.id} ${JSON.stringify(job.payload)}`)
      .filter((mark) => !seen.has(mark));
    if (news.length === 0 && now() < due) return null;
    // Until the read below succeeded: however it fails, it is not repeated at once.
    due = notBefore = now() + CONSENT_RETRY_MS;
    try {
      const consent = await consentNow(deps, settings, pr, threadKey);
      if (consent.reason === "rate-limited" || consent.reason === "unreadable") {
        notBefore = Math.max(notBefore, consent.retryAt?.getTime() ?? 0);
        return null;
      }
      news.forEach((mark) => seen.add(mark));
      notBefore = 0;
      due = now() + CONSENT_LOOK_MS;
      const first = !doubt;
      doubt = !consent.granted;
      if (consent.granted) return null;
      if (first && consent.reason !== "opted-out") {
        due = 0;
        return null;
      }
      const { reason } = consent;
      return {
        ...{ reason: "consent-withdrawn", consent: reason },
        error: new ConsentWithdrawnError(consent),
      };
    } catch (error) {
      if (error instanceof RateLimited) notBefore = Math.max(notBefore, error.resetAt.getTime());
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

/** What is asked while an agent or a check command of a fix runs. */
export const RUN_CHECKS: readonly RunCheckFactory[] = [modeCheck, consentCheck];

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

/** Wraps the handler of a step with a {@link watchRuns}: a run that lost its consent ends the job as `no-consent`. */
export function stoppableStep(create: HandlerFactory): HandlerFactory {
  return (deps) => {
    const handler = create(deps);
    return async (ctx) => {
      try {
        return await handler(ctx);
      } catch (error) {
        if (error instanceof ConsentWithdrawnError) return withoutConsent(error.consent);
        throw error;
      }
    };
  };
}

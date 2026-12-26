import { isLeaseNotHeld } from "../../core/types.js";
import type { HandlerContext, JobKind, TimerHandle } from "../../core/types.js";
import { refreshCommandConsent } from "../consent/index.js";

import { ownershipLost, prOf } from "./common.js";
import type { HandlerDeps } from "./deps.js";
import { ConsentWithdrawnError } from "./post.js";
import type { HandlerFactory } from "./registry.js";
import { RunStoppedError } from "./runStopped.js";
import { withoutConsent } from "./shared.js";

/** How often a running step asks whether it may go on. */
export const RUN_LOOK_MS = 10_000;
/** How often consent is read again while no event about it arrived: an event can get lost. */
export const CONSENT_LOOK_MS = 5 * 60_000;
/** How soon consent is read again after it could not be read. */
export const CONSENT_RETRY_MS = 60_000;

/**
 * Asks once whether the running step may go on: null when it may, else the
 * error the step ends with. The class of that error decides what becomes of
 * the job, as if the handler had thrown it: `RunnersPausedError` puts it back
 * without spending an attempt. {@link ConsentWithdrawnError} ends it quietly.
 */
export type RunCheck = () => Promise<Error | null>;

/** Builds the check for one job, so that it may remember what it saw during that job. */
export type RunCheckFactory = (deps: HandlerDeps, ctx: HandlerContext) => RunCheck;

/** The events after which consent may be gone. */
const CONSENT_EVENTS: readonly JobKind[] = ["comment", "pr.edited", "pr.labeled", "pr.unlabeled"];

/**
 * Whether the pull request is still opted in.
 *
 * The event that says otherwise waits behind the running step, because a
 * thread has one job at a time. So the check looks at what is queued, and
 * asks the code host only when something new is there, or five minutes after
 * the last time.
 *
 * Invariant: ends a run only on consent that was read and is gone. While it
 * cannot be read the run goes on; every write of the step reads it again.
 */
export const consentCheck: RunCheckFactory = (deps, ctx) => {
  const { threadKey } = ctx.job;
  const seen = new Set<string>();
  let due = ctx.clock.now().getTime() + CONSENT_LOOK_MS;
  return async () => {
    const pr = prOf(deps, ctx.job);
    const settings = pr === null ? null : deps.settingsFor(pr.repo);
    if (pr === null || settings === null) return null;
    const queued = await deps.jobs.list({ threadKey, states: ["queued"], kinds: CONSENT_EVENTS });
    // A later event of one comment joins the queued job and changes only what it carries.
    const news = queued
      .map((job) => ({ kind: job.kind, mark: `${job.id} ${JSON.stringify(job.payload)}` }))
      .filter(({ mark }) => !seen.has(mark));
    const now = ctx.clock.now().getTime();
    if (news.length === 0 && now < due) return null;
    news.forEach(({ mark }) => seen.add(mark));
    due = now + CONSENT_RETRY_MS;
    if (settings.consent.mode === "command" && news.some(({ kind }) => kind === "comment")) {
      const { comments } = deps.forges.get(pr.repo.forgeId);
      await refreshCommandConsent(
        {
          ...settings.consentContext,
          ...{ policy: settings.consent, store: deps.commandConsent },
          listComments: (target) => comments.list(target),
          threadKeyOf: () => threadKey,
        },
        pr,
      );
    }
    const consent = await deps.readConsent(pr);
    if (consent.reason === "rate-limited" || consent.reason === "unreadable") {
      due = Math.max(due, consent.retryAt?.getTime() ?? 0);
      return null;
    }
    due = now + CONSENT_LOOK_MS;
    return consent.granted ? null : new ConsentWithdrawnError(consent);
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
  return pr === null || (await deps.modeHolds(pr.repo)) ? null : ownershipLost();
};

/** What every step that runs an agent is asked while it runs. */
export const RUN_CHECKS: readonly RunCheckFactory[] = [modeCheck, consentCheck];

/**
 * Wraps the handler of a step that runs an agent, so that a stop reaches the
 * agent while it works and not only its result.
 *
 * Invariants:
 * - The first check that says no ends the run through the job's own signal,
 *   which kills the whole process tree. What the run used is settled, and its
 *   result is thrown away (`runTicket`).
 * - A step that already has its outcome keeps it: every write of a step reads
 *   the facts again itself.
 * - A check that fails ends nothing. It is asked again at the next look.
 * - Looks never overlap, and none begins after the step ended.
 */
export function watchedStep(
  create: HandlerFactory,
  checks: readonly RunCheckFactory[] = RUN_CHECKS,
): HandlerFactory {
  return (deps) => {
    const handler = create(deps);
    return async (ctx) => {
      const asked = checks.map((check) => check(deps, ctx));
      const controller = new AbortController();
      let stop: RunStoppedError | undefined;
      let timer: TimerHandle | undefined;
      let over = false;
      const look = async (): Promise<void> => {
        for (const check of asked) {
          try {
            const reason = await check();
            if (over || reason === null) continue;
            stop = new RunStoppedError(reason);
            ctx.log.event("run.stopped", { reason: reason.name });
            controller.abort(stop);
            return;
          } catch (error) {
            const name = error instanceof Error ? error.name : "unknown";
            ctx.log.event("run.look.warn", { error: name });
          }
        }
        if (!over) arm();
      };
      const arm = (): void => {
        timer = ctx.clock.setTimer(() => void look(), RUN_LOOK_MS);
      };
      arm();
      try {
        const signal = AbortSignal.any([ctx.signal, controller.signal]);
        return await handler({ ...ctx, signal });
      } catch (error) {
        // A lost lease ends the job whatever else was found: somebody else has it.
        if (stop === undefined || isLeaseNotHeld(error)) throw error;
        if (stop.why instanceof ConsentWithdrawnError) return withoutConsent(stop.why.consent);
        throw stop.why;
      } finally {
        over = true;
        timer?.cancel();
      }
    };
  };
}

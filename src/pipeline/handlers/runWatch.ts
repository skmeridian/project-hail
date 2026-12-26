import { isLeaseNotHeld } from "../../core/types.js";
import type { HandlerContext, JobKind, TimerHandle } from "../../core/types.js";
import { RateLimited } from "../../forge/types.js";
import type { PrRef } from "../../forge/types.js";
import { deriveCommandConsent, refreshCommandConsent } from "../consent/index.js";
import type { ConsentDecision } from "../consent/index.js";

import { prOf } from "./common.js";
import type { HandlerDeps, RepoSettings } from "./deps.js";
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
 * Reads consent as the code host has it now. Under consent by command that is
 * the whole list of comments, not only what an earlier event left in the store.
 *
 * Invariant: the store is written only when the comments no longer opt in, and
 * then from the list that was just read. A refresh marks the store as stale
 * first; one that failed here, with no event queued to repeat it, would leave
 * consent closed for everybody after this look.
 */
async function consentNow(
  deps: HandlerDeps,
  settings: RepoSettings,
  pr: PrRef,
  threadKey: string,
): Promise<ConsentDecision> {
  const { consent: policy, consentContext } = settings;
  if (policy.mode === "command") {
    const { comments } = deps.forges.get(pr.repo.forgeId);
    const listed = await comments.list({ kind: "pr", ...pr });
    if (deriveCommandConsent(policy, threadKey, listed, consentContext)?.state !== "on") {
      await refreshCommandConsent(
        {
          ...{ ...consentContext, policy, store: deps.commandConsent },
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
 * - An event counts as looked at only once consent was read after it. A read
 *   that failed is repeated a minute later, or when the code host allows it.
 */
export const consentCheck: RunCheckFactory = (deps, ctx) => {
  const { threadKey } = ctx.job;
  const seen = new Set<string>();
  const now = (): number => ctx.clock.now().getTime();
  let due = now() + CONSENT_LOOK_MS;
  let notBefore = 0;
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
      return consent.granted ? null : new ConsentWithdrawnError(consent);
    } catch (error) {
      if (error instanceof RateLimited) notBefore = Math.max(notBefore, error.resetAt.getTime());
      throw error;
    }
  };
};

/** What every step that runs an agent is asked while it runs. */
export const RUN_CHECKS: readonly RunCheckFactory[] = [consentCheck];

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

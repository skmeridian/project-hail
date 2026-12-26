import { askedOnce } from "../../authz/roleReader.js";
import { assertCoverage } from "../../core/coverage.js";
import type { OutcomeWithFollowUps } from "../../core/followUps.js";
import { errorText } from "../../core/retry.js";
import { classifyError } from "../../core/types.js";
import type { EffectRecord, Job, NewJob } from "../../core/types.js";
import { repoRefFromKey, threadKeyFor } from "../../forge/types.js";
import type { PullRequest } from "../../forge/types.js";
import { writeModeOf } from "../../forge/writeGuard.js";
import { formatDedupeKey } from "../../util/threadKey.js";
import { isStopId } from "../consent/index.js";
import { buildNotice, retryAction } from "../notices.js";
import type { Notice } from "../types.js";
import { TERMINAL_NOTICE_EFFECT, ignore, ownership, stopJob } from "./common.js";
import { ownershipLost } from "./common.js";
import type { Scope } from "./common.js";
import { WORK_KINDS } from "./carried.js";
import type { HandlerDeps } from "./deps.js";
import { factOf, isDone, recordFact, standingRow } from "./effect.js";
import type { EffectKey } from "./effect.js";
import { finishedAt } from "./finished.js";
import { DESCRIPTION, holdsInForce } from "./holds.js";
import { finishOffJob, unfinishedOff } from "./offCommand.js";
import type { HandlerFactory } from "./registry.js";
import { firstStage } from "./stages.js";
import { activeStops } from "./stops.js";

/** Log event of a job this handler ended without looking at the repository. */
const SKIPPED = "reconcile.skipped";
/**
 * Log event of one pull request that was left alone, with the reason. Not
 * written for one that a job or a wait carries, or that is not opted in: that
 * line would come every hour for each healthy pull request.
 */
export const LEFT_ALONE_EVENT = "reconcile.skipped-pr";
/** Log event of a pull request nobody worked on, which was handed to the router. */
export const PLANNED_EVENT = "reconcile.planned";
/** Log event of a pull request whose work was lost again after {@link PLANNED_EVENT}. The notice names it. */
export const LOST_AGAIN_EVENT = "reconcile.lost-again";
/** Log event of a pull request on which a step ran and nothing followed. The notice names it. */
export const IDLE_EVENT = "reconcile.idle";
/** Log event of an `off` whose work was lost and is finished now. */
export const OFF_RESUMED_EVENT = "reconcile.off-resumed";
/**
 * What this handler did about a head, each `{ at, jobId }`: planned it again
 * (key: the head), told that the work was lost twice (`<head>:told`), saw it
 * idle after a step (`<head>:idle:<step>`) and told that (`<head>:idle-told`).
 */
export const RECONCILE_EFFECT = "reconcile-planned";

/**
 * Most pull requests one run plans or reports; the rest waits for the next
 * run. After a lost database, a long time off or the end of shadow mode every
 * open pull request is without work at once, and each plan costs a review.
 */
export const RECONCILE_PER_RUN = 10;

/**
 * Why a pull request was left alone: the codes of {@link LEFT_ALONE_EVENT}.
 * `carried` and `not-ours` have no line.
 *
 * - `handled`: a step ran at this commit and ended, and nothing followed. It
 *   is told at the second look, once.
 * - `told`: its work was lost twice at this commit and a notice said so.
 * - `too-many-jobs`: more jobs than can be read at once, so nothing is known.
 */
type LeftAlone =
  | "carried"
  | "not-ours"
  | "too-old"
  | "settling"
  | "stopped"
  | "finished"
  | "handled"
  | "paused"
  | "held"
  | "no-consent"
  | "told"
  | "unreadable"
  | "too-many-jobs"
  | "left";
/** What the run found or did, and what it counts as in the closing log line. */
type Finding = LeftAlone | "planned" | "lost" | "idle" | "off-resumed";
/** Findings without a line of their own: these are at work, not Hail's, or logged as what they are. */
const NO_LINE: readonly Finding[] = [
  ...(["carried", "not-ours", "planned", "lost", "idle", "off-resumed"] as const),
];

/** The step the router starts a commit with, in words for a person. */
const STARTS_WITH: Readonly<Record<ReturnType<typeof firstStage>, string>> = {
  "run.internal-review": "the internal review",
  "run.measure": "the external review",
  "run.external-review": "the external review",
  "run.merge": "the check whether it may merge",
};

/**
 * The event that has the router look at one pull request again: the kind and
 * the key a pushed commit has, so it merges with an event that is queued at
 * the same moment. It names no author, like a polled event.
 */
function lookAgain(threadKey: string, headSha: string): NewJob {
  const kind = "pr.synchronize";
  return {
    ...{ kind, threadKey, dedupeKey: formatDedupeKey(threadKey, kind) },
    payload: { headSha, reconcile: true },
  };
}

/** The most jobs of one pull request that are read, which is the most a store returns at once. */
const JOBS_READ = 1_000;

/** What one read of the database says about a pull request at its head. */
interface Standing {
  /** Null: nothing carries it, and nothing speaks against planning it. */
  readonly against: LeftAlone | null;
  /** All jobs of the thread at that moment; what is planned must find no other one. */
  readonly seen: readonly string[];
  /** The step that ran last at the head, when `against` is `handled`. */
  readonly step?: string;
  /** The stops by `off` on record. Whether one still counts, only consent knows. */
  readonly stops: readonly string[];
}

/**
 * The step that ran last at this commit and ended by itself, by its job, or null.
 *
 * A pull request may wait for something outside that no wait names, and then
 * looks like a loss without being one. So any step that came to its end counts
 * as handled, and nothing is planned. An event does not: it can end without a step, and one that was
 * superseded did not do its work. Job rows are kept for a time only; a verdict
 * at the commit outlives them.
 */
async function stepRan(
  deps: HandlerDeps,
  threadKey: string,
  head: string,
  jobs: readonly Job[],
): Promise<string | null> {
  const ran = jobs.filter(
    ({ kind, state, outcome, payload }) =>
      WORK_KINDS.includes(kind) &&
      (state === "done" || state === "failed") &&
      outcome?.kind !== "superseded" &&
      payload["headSha"] === head,
  );
  const endOf = ({ finishedAt: at }: Job): number => at?.getTime() ?? 0;
  const last = ran.reduce<Job | null>(
    (latest, job) => (latest === null || endOf(job) >= endOf(latest) ? job : latest),
    null,
  );
  if (last !== null) return last.id;
  const verdicts = await deps.agentStep.verdicts.history(threadKey);
  return verdicts.some(({ headSha }) => headSha === head) ? "verdict" : null;
}

/**
 * What stands for or against planning a pull request, from the database alone.
 * A hold on record counts, except one of the description: whether that one
 * still stands is only known from the code host ({@link heldNow}). A stop by
 * `off` is no hold: whether a later opt-in answered it is for consent to say.
 */
async function standingOf(
  deps: HandlerDeps,
  scope: Pick<Scope, "host" | "repo" | "settings">,
  pr: PullRequest,
  settled: Date,
): Promise<Standing> {
  const threadKey = threadKeyFor(pr.ref, deps.forges.defaultForgeId);
  const head = pr.headSha;
  // The jobs first: a step that ends in between has stored its wait or its notice before its job is gone.
  const jobs = await deps.jobs.list({ threadKey, limit: JOBS_READ });
  const seen = jobs.map(({ id }) => id);
  const active = await deps.holds.active(threadKey);
  const stops = active.filter(({ id }) => isStopId(id)).map(({ id }) => id);
  const found = (against: LeftAlone | null): Standing => ({ against, seen, stops });
  const waits = await deps.waits.list(threadKey);
  const notice = { threadKey, kind: TERMINAL_NOTICE_EFFECT, key: head, head };
  const terminal = await isDone(deps, scope, notice);
  const report = assertCoverage({
    threads: [{ threadKey, head }],
    ...{ jobs: jobs.filter(({ state }) => state === "queued" || state === "claimed"), waits },
    notices: terminal ? [{ threadKey, head, terminal: true }] : [],
    // A wait that just ran out belongs to the worker that takes it.
    now: settled,
  });
  const state = report.threads[0]?.state;
  if (state !== "uncovered") return found(state === "notice" ? "stopped" : "carried");
  if (await finishedAt(deps, scope, threadKey, head)) return found("finished");
  // What was not read cannot be told from a job that came meanwhile.
  if (jobs.length >= JOBS_READ) return found("too-many-jobs");
  const subject = { threadKey, repo: scope.repo.slug };
  const pauses = await deps.agentStep.breakers.listOpen(deps.clock.now(), subject);
  // A pause of one runner is no reason: another may take the step.
  if (pauses.some((pause) => pause.scope !== "runner")) return found("paused");
  if (active.some(({ id }) => !isStopId(id) && !id.startsWith(DESCRIPTION))) return found("held");
  // Without an opt-in in this mode nothing that ran here counts: the label was off, or it was shadow mode.
  if ((await deps.optIns.get(threadKey)) === null) return found(null);
  const step = await stepRan(deps, threadKey, head, jobs);
  return step === null ? found(null) : { ...found("handled"), step };
}

/**
 * Whether any hold is in force, read from the code host now. One that is asked
 * for in a comment nobody handled is recorded, so {@link standingOf} sees it after this.
 */
async function heldNow(deps: HandlerDeps, scope: Scope, pr: PullRequest): Promise<boolean> {
  const threadKey = threadKeyFor(pr.ref, deps.forges.defaultForgeId);
  const { byCommand, inBody } = await holdsInForce(deps, scope, threadKey, pr);
  return byCommand.length + inBody.length > 0;
}

/** A pull request that may be acted on, and the stops on record before its consent was read. */
interface Asked {
  readonly pr: PullRequest;
  readonly stops: readonly string[];
}

/** The notice that a step ran and nothing followed it. It only informs. */
function idleNotice(threadKey: string, head: string, retryTag: string): Notice {
  return buildNotice({
    ...{ kind: "work-lost", reason: "nothing-follows", threadKey, head },
    what: "Nothing is planned for this pull request, so Hail does not go on by itself.",
    why: "Hail's last step at this commit ended, and no other step, no wait and no notice followed it. Either the next step was lost, or the pull request waits for something that Hail has no record of. This stops nothing: a review, a check or a comment goes on as usual.",
    actions: [
      retryAction({ retryTag }),
      `Operator: look for ${IDLE_EVENT} in Hail's log, and for the job that ended before it.`,
    ],
  });
}

/**
 * The handler of `reconcile.repo`: it finds the open, opted-in pull requests
 * nobody works on, because an event or a job was lost, and hands each to the
 * router, which derives the next step from the code host.
 *
 * Invariants:
 * - It decides no step. Consent, the loop limits and the next stage stay the
 *   router's, and consent and the holds are read before anything is planned.
 * - A pull request with a queued or running job, a wait that has not run out,
 *   a hold, a pause, a stop that was announced at this commit, a step that ran
 *   there or a loop that is finished there is not planned. In doubt neither:
 *   what cannot be read plans nothing, and the next run looks again. One that
 *   cannot be read does not keep the others from being looked at.
 * - A person may stop a pull request while the list is worked through. So
 *   those to be planned are read again from the code host at the end, and the
 *   stops and holds in the database after that, right before anything is
 *   written. The router reads consent and the stop once more.
 * - The job is stored only while no other one of the pull request is queued,
 *   running or unknown to the read (`enqueueIfIdle`).
 * - The job and the record that the commit was planned are stored together or
 *   not at all, so what counts as the second loss always follows a first plan.
 * - A commit is planned once. When it is without work again after that, the
 *   loss is no accident: one notice says so. It informs and stops nothing, so
 *   an event of the pull request goes on as usual. A new commit, or a trusted
 *   retry, starts afresh.
 * - Where a step ran and nothing followed, one notice per commit says so, at
 *   the second look that finds the same step the last one. So every opted-in
 *   pull request has a job, a wait or a notice. It cannot be told from one that
 *   waits for something outside, so nothing is planned and nothing is stopped.
 * - Safe to run late, twice or beside an event: the job it queues has the key
 *   of an ordinary event, and a retried job does not take what it planned
 *   itself for an earlier loss, nor does it tell one twice.
 * - One run plans at most {@link RECONCILE_PER_RUN}, the longest without
 *   activity first, so that none starves, and logs how many it left. Each plan then passes the same limits
 *   and budgets as the work an event starts.
 * - A pull request Hail knows is looked at however old it is, one it has
 *   never seen only within `reconcile.lookback`. A closing that was lost is
 *   the task `threads.unseen`'s.
 * - An `off` on record whose work was lost is finished: the opt-in is still
 *   open, or the answer is missing. The job is the one its comment made; it
 *   reads everything again, posts at most the one answer and starts nothing.
 *   At most {@link RECONCILE_PER_RUN} of these in one run, and only one with no
 *   job on its way.
 * - Every plan and every second loss is logged and counted: each is a lost
 *   event or a defect. Whoever is left alone for another reason than a job or
 *   a wait has a line with that reason.
 */
export const reconcileHandler: HandlerFactory = (deps) => async (ctx) => {
  const { defaultForgeId } = deps.forges;
  const repo = repoRefFromKey(ctx.job.threadKey, defaultForgeId);
  if (repo === null) return ignore(ctx, SKIPPED, "no-repository", "the job names no repository");
  const settings = deps.forges.ids().includes(repo.forgeId) ? deps.settingsFor(repo) : null;
  if (settings === null) {
    return ignore(ctx, SKIPPED, "repo-not-configured", "the repository is not configured");
  }
  const grant = await ownership(deps, repo);
  if (!grant.allowed) {
    if (grant.notNow === true) throw ownershipLost();
    return ignore(ctx, SKIPPED, "not-owned", "this installation may not act on the repository");
  }
  const { settleMs, lookbackMs } = settings.reconcile;
  const { consent } = settings;
  const label = consent.mode === "label" ? consent.label.toLowerCase() : null;
  const host = deps.forges.get(repo.forgeId);
  const scope = { host, repo, settings };
  const { epoch } = grant;
  const permissions = askedOnce(deps.permissions(repo.forgeId));
  const held = (pr: PullRequest): Promise<boolean> =>
    heldNow(deps, { ...scope, pr: pr.ref, epoch, permissions, roles: new Map() }, pr);
  if (writeModeOf(host, repo) === "off") {
    return ignore(ctx, SKIPPED, "writes-off", "writes are off for this repository");
  }
  const now = deps.clock.now();
  const settled = new Date(now.getTime() - settleMs);
  const followUps: NewJob[] = [];

  const keyOf = (pr: PullRequest): string => threadKeyFor(pr.ref, defaultForgeId);
  const consented = async (pr: PullRequest): Promise<boolean> =>
    (await deps.readConsent(pr.ref)).granted;

  const mine = { at: now.toISOString(), jobId: ctx.job.id };
  /** When a record of this handler was made, or NaN. */
  const madeAt = (row: EffectRecord): number => {
    const at = row.detail?.["at"];
    return typeof at === "string" ? Date.parse(at) : Number.NaN;
  };
  /** Whether another job told this already. One that is tried again tells again. */
  const isTold = async (key: EffectKey, what: string): Promise<boolean> => {
    const told = await standingRow(deps, scope, { ...key, key: `${key.key}:${what}` });
    return told !== null && told.detail?.["jobId"] !== ctx.job.id;
  };
  const about = (pr: PullRequest): EffectKey & { readonly head: string } => {
    const head = pr.headSha;
    return { threadKey: keyOf(pr), kind: RECONCILE_EFFECT, key: head, head };
  };
  /** Whether an earlier look found the same step the last one too, and nobody was told. Notes the first look. */
  const isIdleAgain = async (pr: PullRequest, step: string): Promise<boolean> => {
    const key = about(pr);
    if ((await isTold(key, "idle-told")) || (await isTold(key, "told"))) return false;
    const looked = { ...key, key: `${key.key}:idle:${step}` };
    const row = await standingRow(deps, scope, looked);
    if (row === null) await recordFact(deps, scope, looked, mine);
    return row !== null && madeAt(row) <= settled.getTime();
  };

  const toPlan: PullRequest[] = [];
  let resumed = 0;
  /** Has an `off` finished whose work was lost. Null: there is none. Reads the database only. */
  const finishOff = async (threadKey: string): Promise<Finding | null> => {
    const off = await unfinishedOff(deps, scope, threadKey);
    if (off === null) return null;
    const jobs = await deps.jobs.list({ threadKey, limit: JOBS_READ });
    if (jobs.length >= JOBS_READ) return "too-many-jobs";
    if (jobs.some(({ state }) => state === "queued" || state === "claimed")) return "carried";
    if (resumed >= RECONCILE_PER_RUN) return "left";
    const seen = jobs.map(({ id }) => id);
    if (!(await deps.jobs.enqueueIfIdle(finishOffJob(scope, threadKey, off), seen))) {
      return "carried";
    }
    resumed += 1;
    deps.metrics.inc("hail_reconcile_total", { result: "off-resumed" });
    ctx.log.event(OFF_RESUMED_EVENT, { thread_key: threadKey });
    return "off-resumed";
  };
  /** A first look at one pull request of the list. Null: nothing carries it, and it is in `toPlan`, to be planned or told. */
  const lookAt = async (pr: PullRequest): Promise<Finding | null> => {
    const updated = Date.parse(pr.updatedAt);
    if (updated > settled.getTime()) return "settling"; // Its own event may still be on the way.
    const stopped = await finishOff(keyOf(pr));
    if (stopped !== null) return stopped;
    if ((await deps.optIns.get(keyOf(pr))) === null) {
      const opted = label === null || pr.labels.some((name) => name.toLowerCase() === label);
      if (!opted) return "not-ours";
      if (updated < now.getTime() - lookbackMs) return "too-old";
    }
    const { against, step } = await standingOf(deps, scope, pr, settled);
    const idle = step !== undefined && (await isIdleAgain(pr, step));
    if (against !== null && !idle) return against;
    if (toPlan.length >= RECONCILE_PER_RUN) return "left";
    if (!(await consented(pr))) return "no-consent";
    if (await held(pr)) return "held";
    toPlan.push(pr);
    return null;
  };

  /**
   * Plans one pull request, or tells that its work was lost again or that
   * nothing follows its last step. Reads the database only. `stops`: those on
   * record before consent was read; one that came after it still counts.
   */
  const act = async ({ pr, stops }: Asked): Promise<Finding> => {
    const key = about(pr);
    const { threadKey, head } = key;
    const row = await standingRow(deps, scope, key);
    const { against, seen, step, stops: onRecord } = await standingOf(deps, scope, pr, settled);
    if (onRecord.some((id) => !stops.includes(id))) return "held";
    if (step !== undefined && (await isIdleAgain(pr, step))) {
      await recordFact(deps, scope, { ...key, key: `${head}:idle-told` }, mine);
      deps.metrics.inc("hail_reconcile_total", { result: "idle" });
      ctx.log.event(IDLE_EVENT, { thread_key: threadKey, head });
      followUps.push(stopJob(idleNotice(threadKey, head, settings.tags.retry)));
      return "idle";
    }
    if (against !== null) return against;

    if (row === null) {
      // The router's own first write. It also settles whose key this is after a rename.
      await deps.threads.ensure(threadKey, repo.slug, pr.ref.number, pr.ref.repo.id);
      const fact = await factOf(deps, scope, key, mine);
      if (!(await deps.jobs.enqueueIfIdle(lookAgain(threadKey, head), seen, fact)))
        return "carried";
      deps.metrics.inc("hail_reconcile_total", { result: "planned" });
      ctx.log.event(PLANNED_EVENT, { thread_key: threadKey, head });
      return "planned";
    }
    if (madeAt(row) > settled.getTime()) return "settling";
    if (await isTold(key, "told")) return "told";
    await recordFact(deps, scope, { ...key, key: `${head}:told` }, mine);
    deps.metrics.inc("hail_reconcile_total", { result: "lost-again" });
    ctx.log.event(LOST_AGAIN_EVENT, { thread_key: threadKey, head });
    const notice = buildNotice({
      ...{ kind: "work-lost", reason: "lost-again", threadKey, head },
      what: "Hail lost its work on this pull request twice and does not start it again by itself.",
      why: `Hail found nothing working on this commit, started it again, and the work was lost a second time. This points to a defect in Hail or to its worker being stopped, not to the pull request. Hail would now start this commit from the beginning, with ${STARTS_WITH[firstStage(deps.stages(repo))]}, but does not, so that it does not go in circles. This stops nothing: a review, a check or a comment goes on as usual.`,
      actions: [
        retryAction({ retryTag: settings.tags.retry }),
        // Without the operator the next attempt is likely to end the same way.
        `Operator: look for ${LOST_AGAIN_EVENT} in Hail's log.`,
      ],
    });
    followUps.push(stopJob(notice));
    return "lost";
  };

  const counts: Partial<Record<Finding, number>> = {};
  const open = await host.prs.list(repo, { state: "open" });
  const byActivity = [...open].sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt));
  const count = (pr: PullRequest, found: Finding): void => {
    counts[found] = (counts[found] ?? 0) + 1;
    if (NO_LINE.includes(found)) return;
    ctx.log.event(LEFT_ALONE_EVENT, { thread_key: keyOf(pr), head: pr.headSha, reason: found });
  };
  /** Looks at one pull request. What cannot be read passes over that one only. */
  const guarded = async <T>(pr: PullRequest, look: () => Promise<T>): Promise<T | "unreadable"> => {
    try {
      return await look();
    } catch (error) {
      // These concern the job and not the pull request: the next one would meet the same.
      const { retryClass } = classifyError(error);
      if (["lease-lost", "rate-limited", "paused"].includes(retryClass)) throw error;
      ctx.log.event("reconcile.unreadable", { thread_key: keyOf(pr), error: errorText(error) });
      return "unreadable";
    }
  };
  for (const pr of byActivity) {
    const found = await guarded(pr, () => lookAt(pr));
    if (found !== null) count(pr, found);
  }
  // Every call to the code host comes before the first `act`, so that none lies between the last
  // read of a hold or a stop and the write that ignores it.
  const last: Asked[] = [];
  for (const seen of toPlan) {
    const found = await guarded(seen, async () => {
      const pr = await host.prs.get(seen.ref);
      if (pr.state !== "open" || pr.headSha !== seen.headSha) return "settling";
      const stops = (await activeStops(deps, keyOf(pr))).map(({ id }) => id);
      if (!(await consented(pr))) return "no-consent";
      if (await held(pr)) return "held";
      last.push({ pr, stops });
      return null;
    });
    if (found !== null) count(seen, found);
  }
  for (const asked of last) count(asked.pr, await guarded(asked.pr, () => act(asked)));
  ctx.log.event("reconcile.done", { open: open.length, ...counts });
  const outcome: OutcomeWithFollowUps = {
    kind: "done",
    reason:
      (counts.planned ?? 0) + (counts.lost ?? 0) + (counts.idle ?? 0) + resumed > 0
        ? "work-was-lost"
        : "all-carried",
    summary: `${String(counts.planned ?? 0)} pull request(s) planned again, ${String(counts.lost ?? 0)} told that the work was lost again, ${String(counts.idle ?? 0)} told that nothing follows, ${String(resumed)} stop(s) finished, ${String(counts.left ?? 0)} left for the next run`,
    followUps,
  };
  return outcome;
};

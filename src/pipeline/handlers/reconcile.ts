import { assertCoverage } from "../../core/coverage.js";
import type { OutcomeWithFollowUps } from "../../core/followUps.js";
import type { NewJob } from "../../core/types.js";
import { repoRefFromKey, threadKeyFor } from "../../forge/types.js";
import type { PullRequest } from "../../forge/types.js";
import { writeModeOf } from "../../forge/writeGuard.js";
import { formatDedupeKey } from "../../util/threadKey.js";
import { TERMINAL_NOTICE_EFFECT, ignore, noticeJob, ownership, ownershipLost } from "./common.js";
import type { Scope } from "./common.js";
import type { HandlerDeps } from "./deps.js";
import { isDone, recordFact, standingRow } from "./effect.js";
import { finishedAt } from "./finished.js";
import { holdsInForce } from "./holds.js";
import type { HandlerFactory } from "./registry.js";

/** Log event of a job this handler ended without looking at the repository. */
const SKIPPED = "reconcile.skipped";
/** Log event of a pull request nobody worked on, which was handed to the router. */
export const PLANNED_EVENT = "reconcile.planned";
/** Log event of a pull request whose work was lost again after {@link PLANNED_EVENT}. The notice names it. */
export const LOST_AGAIN_EVENT = "reconcile.lost-again";
/** The record that a head was planned again (key: the head): `{ at, jobId }`. */
export const RECONCILE_EFFECT = "reconcile-planned";

/**
 * Most pull requests one run plans or reports; the rest waits for the next
 * run. After a lost database, a long time off or the end of shadow mode every
 * open pull request is without work at once, and each plan costs a review.
 */
export const RECONCILE_PER_RUN = 10;

/** What {@link lookAt} found, and what it counts as in the closing log line. */
type Finding =
  "carried" | "settling" | "not-ours" | "held" | "no-consent" | "planned" | "lost" | "left";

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

/** Whether a job, a wait, a notice that stands or a finished loop carries the pull request at its head. */
async function carried(
  deps: HandlerDeps,
  scope: Pick<Scope, "host" | "repo">,
  threadKey: string,
  head: string,
  settled: Date,
): Promise<boolean> {
  // The jobs first: a step that ends in between has stored its wait or its notice before its job is gone.
  const live = () => deps.jobs.list({ threadKey, states: ["queued", "claimed"] });
  const jobs = await live();
  const waits = await deps.waits.list(threadKey);
  const notice = { threadKey, kind: TERMINAL_NOTICE_EFFECT, key: head, head };
  const terminal = await isDone(deps, scope, notice);
  const report = assertCoverage({
    ...{ threads: [{ threadKey, head }], jobs, waits },
    notices: terminal ? [{ threadKey, head, terminal: true }] : [],
    // A wait that just ran out belongs to the worker that takes it.
    now: settled,
  });
  if (report.threads[0]?.state !== "uncovered") return true;
  if (await finishedAt(deps, scope, threadKey, head)) return true;
  // And once more: a wait that was handed over between the reads is a job now.
  return (await live()).length > 0;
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
 *   a hold, a stop that was announced at this commit or a loop that is
 *   finished there is left alone. In doubt it is too: an unreadable consent
 *   plans nothing, and the next run looks again.
 * - A commit is planned once. When it is without work again after that, the
 *   loss is no accident: one notice says so and hands the pull request to a
 *   person. A new commit, or a trusted retry, starts afresh.
 * - Safe to run late, twice or beside an event: the job it queues has the key
 *   of an ordinary event, and a retried job repeats its own plan and does not
 *   take it for an earlier one.
 * - One run plans at most {@link RECONCILE_PER_RUN}, the latest activity
 *   first, and logs how many it left. Each plan then passes the same limits
 *   and budgets as the work an event starts.
 * - A pull request Hail knows is looked at however old it is, one it has
 *   never seen only within `reconcile.lookback`. A closing that was lost is
 *   the task `threads.unseen`'s.
 * - Every plan and every second loss is logged and counted: each is a lost
 *   event or a defect.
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
  const scope = { host, repo };
  if (writeModeOf(host, repo) === "off") {
    return ignore(ctx, SKIPPED, "writes-off", "writes are off for this repository");
  }
  const now = deps.clock.now();
  const settled = new Date(now.getTime() - settleMs);
  const followUps: NewJob[] = [];

  const lookAt = async (pr: PullRequest): Promise<Finding> => {
    const threadKey = threadKeyFor(pr.ref, defaultForgeId);
    const head = pr.headSha;
    const updated = Date.parse(pr.updatedAt);
    if (updated > settled.getTime()) return "settling"; // Its own event may still be on the way.
    if ((await deps.optIns.get(threadKey)) === null) {
      const opted = label === null || pr.labels.some((name) => name.toLowerCase() === label);
      if (!opted || updated < now.getTime() - lookbackMs) return "not-ours";
    }
    const key = { threadKey, kind: RECONCILE_EFFECT, key: head, head };
    const row = await standingRow(deps, scope, key);
    if (await carried(deps, scope, threadKey, head, settled)) return "carried";
    const holds = await holdsInForce(deps, { settings }, threadKey, pr);
    if (holds.byCommand.length + holds.inBody.length > 0) return "held";
    if (followUps.length >= RECONCILE_PER_RUN) return "left";
    if (!(await deps.readConsent(pr.ref)).granted) return "no-consent";

    const jobId = row?.detail?.["jobId"];
    if (row === null || jobId === ctx.job.id) {
      // The router's own first write. It also settles whose key this is after a rename.
      await deps.threads.ensure(threadKey, repo.slug, pr.ref.number, pr.ref.repo.id);
      await recordFact(deps, scope, key, { at: now.toISOString(), jobId: ctx.job.id });
      deps.metrics.inc("hail_reconcile_total", { result: "planned" });
      ctx.log.event(PLANNED_EVENT, { thread_key: threadKey, head });
      followUps.push(lookAgain(threadKey, head));
      return "planned";
    }
    const planned = row.detail?.["at"];
    const at = typeof planned === "string" ? Date.parse(planned) : Number.NaN;
    if (at > settled.getTime()) return "settling";
    deps.metrics.inc("hail_reconcile_total", { result: "lost-again" });
    ctx.log.event(LOST_AGAIN_EVENT, { thread_key: threadKey, head });
    const detail = `Hail found nothing working on this commit, started it again, and the work was lost a second time. This points to a defect in Hail or to its worker being stopped, not to the pull request.`;
    followUps.push(noticeJob(threadKey, { kind: "work-lost", reason: "lost-again", head, detail }));
    return "lost";
  };

  const counts: Partial<Record<Finding, number>> = {};
  const open = await host.prs.list(repo, { state: "open" });
  // The latest activity first: that is where somebody waits for an answer.
  const byActivity = [...open].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  for (const pr of byActivity) {
    const found = await lookAt(pr);
    counts[found] = (counts[found] ?? 0) + 1;
  }
  ctx.log.event("reconcile.done", { open: open.length, ...counts });
  const outcome: OutcomeWithFollowUps = {
    kind: "done",
    reason: followUps.length > 0 ? "work-was-lost" : "all-carried",
    summary: `${String(counts.planned ?? 0)} pull request(s) planned again, ${String(counts.lost ?? 0)} told that the work was lost again, ${String(counts.left ?? 0)} left for the next run`,
    followUps,
  };
  return outcome;
};

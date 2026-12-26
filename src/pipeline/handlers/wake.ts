import { followUpJob } from "../../core/waits.js";
import type { HandlerContext, Job, JobKind, NewJob } from "../../core/types.js";
import { prRefFromThreadKey, repoRefFromKey } from "../../forge/types.js";
import type { Comment } from "../../forge/types.js";

import { carries, coverageOf, WORK_KINDS } from "./carried.js";
import { ignore, ownership, ownershipLost, readPr } from "./common.js";
import type { Scope } from "./common.js";
import type { HandlerDeps } from "./deps.js";
import type { HandlerFactory } from "./registry.js";
import { lookAtReviewCheck, REVIEW_LOOK_MS } from "./reviewLook.js";
import { routeHandler, routeOpen } from "./route.js";
import type { StageOutcome } from "./stageKit.js";

/** Log event of a check event about a commit, with the number of pull requests it was handed to. */
const CHECKS_EVENT = "checks.reported";

/** The kind and key of the event handed to a pull request: one for every kind of check event, so many become one. */
function checksJob(threadKey: string, headSha: string): NewJob {
  const kind: JobKind = "check_suite";
  return { kind, threadKey, dedupeKey: `${threadKey}:${kind}`, payload: { headSha } };
}

/** Whether a thread has a step under way or waits for something. */
async function inTheLoop(deps: HandlerDeps, threadKey: string): Promise<boolean> {
  // The jobs first: a step that ends in between has stored its wait before its job is gone.
  const jobs = await deps.jobs.list({ threadKey, states: ["queued", "claimed"] });
  if (jobs.some((job) => WORK_KINDS.includes(job.kind))) return true;
  return (await deps.waits.list(threadKey)).length > 0;
}

/**
 * The handler of `check_suite` and `workflow_run`.
 *
 * Code hosts report checks for a commit, not for a pull request, so such an
 * event names only the repository. It is handed on, as an event of its own,
 * to every pull request whose recorded head is that commit and whose loop is
 * under way. An event that names a pull request goes to the router at once.
 *
 * Invariants:
 * - The event is a hint. Nothing it says about a result is passed on: the
 *   router wakes what waits for checks, and the gate reads the checks itself.
 * - However many checks report, one event is queued per pull request, and
 *   the wait it wakes is handed over once.
 * - No request goes to the code host here. A pull request that is closed,
 *   finished or was told a stop costs none later either, unless Hail publishes
 *   its own check with a required external review: then one look follows.
 */
export const checksHandler: HandlerFactory = (deps) => {
  const route = routeHandler(deps);
  return async (ctx) => {
    const { job, log } = ctx;
    const { defaultForgeId } = deps.forges;
    if (prRefFromThreadKey(job.threadKey, defaultForgeId) !== null) return route(ctx);
    const skip = (reason: string, summary: string): StageOutcome =>
      ignore(ctx, "route.ignored", reason, summary);
    const repo = repoRefFromKey(job.threadKey, defaultForgeId);
    const headSha = job.payload["headSha"];
    if (repo === null || typeof headSha !== "string" || headSha === "") {
      return skip("no-thread", "the event names neither a pull request nor a commit");
    }
    const settings = deps.forges.ids().includes(repo.forgeId) ? deps.settingsFor(repo) : null;
    if (settings === null) {
      deps.metrics.inc("hail_unconfigured_repo_events_total");
      log.event("repo.unconfigured.warn", { forge: repo.forgeId, repo: repo.slug });
      return skip("repo-not-configured", "the repository is not configured");
    }
    const grant = await ownership(deps, repo);
    if (!grant.allowed) {
      if (grant.notNow === true) throw ownershipLost();
      return skip("not-owned", "this installation may not act on the repository");
    }
    const followUps: NewJob[] = [];
    for (const { threadKey } of await deps.threads.list({
      repo: repo.slug,
      headSha,
      limit: 1_000,
    })) {
      // The same path can exist on two code hosts.
      const of = prRefFromThreadKey(threadKey, defaultForgeId);
      if (of?.repo.forgeId !== repo.forgeId) continue;
      if (await inTheLoop(deps, threadKey)) followUps.push(checksJob(threadKey, headSha));
      // The check may be an external reviewer's answer, and the published pass stands after a stop.
      else
        followUps.push(
          ...(await lookAtReviewCheck(deps, { repo, settings }, threadKey, REVIEW_LOOK_MS)),
        );
    }
    log.event(CHECKS_EVENT, { head: headSha, threads: followUps.length });
    return {
      kind: "done",
      reason: "checks-reported",
      summary: `handed to ${String(followUps.length)} pull request(s) at this commit`,
      followUps,
    };
  };
};

/**
 * The next step of an opted-in pull request that nothing carries, after a
 * comment job that found consent standing. Under consent by command a comment
 * can give consent back without being a command: a trusted person edits an
 * `off` out, or an `on` in again whose first run is on record. The withdrawal
 * ended everything, so nobody else would start the loop.
 *
 * Invariants:
 * - `planned` is what the comment job itself leaves. When that carries the
 *   thread, or anything else does, nothing is planned, so no step runs twice.
 * - A closed opt-in is a new one, whatever carries the thread, as in the router.
 * - Asks the code host only when there is something to start, or while no head
 *   is on record. The router plans the step, and reads consent before each change.
 */
export async function startUncarried(
  deps: HandlerDeps,
  ctx: HandlerContext,
  scope: Scope,
  threadKey: string,
  planned: readonly NewJob[],
): Promise<readonly NewJob[]> {
  if (planned.some(carries)) return [];
  const optedIn = (await deps.optIns.get(threadKey)) !== null;
  const carriedAt = async (head: string): Promise<boolean> =>
    optedIn && (await coverageOf(deps, scope, ctx.job, { threadKey, head }, [])) !== "uncovered";
  const head = (await deps.threads.get(threadKey))?.headSha ?? null;
  if (head !== null && (await carriedAt(head))) return [];
  const pr = await readPr(scope);
  if (pr?.state !== "open") return [];
  // Opted in by a command before the router saw the pull request: no head is recorded yet, and
  // the router would take that for a new commit and plan the first step beside the one under way.
  if (head === null && (await carriedAt(pr.headSha))) return [];
  return (await routeOpen(deps, ctx, scope, pr)).followUps ?? [];
}

/**
 * How long after a comment the step that waits for one looks. Everything
 * written in between is read by the same look, so a chatty pull request
 * costs at most 30 looks an hour, however many comments it gets.
 */
export const COMMENT_LOOK_MS = REVIEW_LOOK_MS;

/**
 * The look a new or edited comment causes: the job that a wait for comments
 * names, a little later. Empty when nothing waits for a comment, when a look
 * is queued already, and for Hail's own comments, which answer nothing. Where
 * Hail publishes its own check, the comment also causes a look at that.
 *
 * Invariants:
 * - Only a wake. Who wrote the comment and what it says is judged by the step
 *   when it reads the comments itself, so an author without a role or a bot
 *   wakes it like anybody else. An event need not name the author.
 * - A comment that the code host itself returns without an account id wakes
 *   nothing: it could be Hail's own.
 * - The wait stays until the step has looked, so the thread is carried all along.
 * - A queued look is left alone: a second enqueue would put it off again, and
 *   steady comments would put it off for ever.
 */
export async function lookAfterComment(
  deps: Pick<HandlerDeps, "waits" | "jobs" | "self" | "clock" | "stages">,
  ctx: Pick<HandlerContext, "job" | "log">,
  scope: Pick<Scope, "repo" | "settings">,
  comment: Pick<Comment, "author">,
): Promise<NewJob[]> {
  const { threadKey } = ctx.job;
  const { id } = comment.author;
  if (id === undefined || id === "" || deps.self(scope.repo.forgeId).accountIds.includes(id))
    return [];
  const waiting = (await deps.waits.list(threadKey)).filter((wait) =>
    wait.resumeOn.includes("comment"),
  );
  const looks = waiting.map(followUpJob).filter((job): job is NewJob => job !== null);
  const check = await lookAtReviewCheck(deps, scope, threadKey, COMMENT_LOOK_MS);
  if (looks.length === 0) return check;
  const queued = await deps.jobs.list({ threadKey, states: ["queued"] });
  const isQueued = (job: NewJob): boolean =>
    queued.some((other: Job) => other.dedupeKey === job.dedupeKey);
  const availableAt = new Date(deps.clock.now().getTime() + COMMENT_LOOK_MS);
  const due = [...new Map(looks.map((job) => [job.dedupeKey, job])).values()]
    .filter((job) => !isQueued(job))
    .map((job) => ({ ...job, availableAt }));
  if (due.length > 0)
    ctx.log.event("comment.look", { kinds: due.map((job) => job.kind).join(",") });
  return [...due, ...check];
}

import { askedOnce } from "../../authz/roleReader.js";
import type { Account, PermissionLookup } from "../../authz/types.js";
import { TransientError } from "../../core/types.js";
import type { HandlerContext, Job, NewJob, Outcome } from "../../core/types.js";
import { RunnersPausedError } from "../../core/types.js";
import { isHostError, prRefFromThreadKey } from "../../forge/types.js";
import type { Actor, CodeHost, PrRef, PullRequest, RepoRef } from "../../forge/types.js";
import { noticeKey } from "../notices.js";
import type { Notice, NoticeKind } from "../types.js";

import type { AccountRole } from "./accountRole.js";
import type { HandlerDeps, OwnershipGrant, RepoSettings } from "./deps.js";

/** What a handler knows after the checks every handler makes before reading anything else. */
export interface Scope {
  readonly host: CodeHost;
  readonly repo: RepoRef;
  readonly pr: PrRef;
  readonly settings: RepoSettings;
  /** The ownership epoch the job started under; `effect()` refuses to write under another. */
  readonly epoch: number;
  /** What the forge says about accounts, asked once per account in this job. Undefined: it cannot say. */
  readonly permissions: PermissionLookup | undefined;
  /** Roles known in this job, by account id or by review and account id: only `accountRole()` uses it. */
  readonly roles: Map<string, AccountRole>;
}

/**
 * Asks the ownership seam, failing closed: a throw or a malformed answer is
 * "not allowed", and so is a grant without a usable epoch, because a write
 * could not be fenced under it.
 */
export async function ownership(deps: HandlerDeps, repo: RepoRef): Promise<OwnershipGrant> {
  try {
    const grant = await deps.mayAct(repo);
    const usable = grant.allowed === true && Number.isSafeInteger(grant.epoch) && grant.epoch > 0;
    return usable ? grant : { allowed: false, notNow: !grant.allowed && grant.notNow === true };
  } catch {
    return { allowed: false, notNow: true };
  }
}

/**
 * The error for a repository that this installation serves but does not hold
 * now, or no longer: the job is queued again without spending an attempt and
 * without a notice, because nothing failed. It is due again at once: whoever
 * owns the repository continues, and a worker that does not is told to wait
 * before its handler runs. `jobs.max_deferrals` bounds how often.
 */
export function ownershipLost(): RunnersPausedError {
  return new RunnersPausedError("the repository's ownership changed during the job", new Date(0));
}

/**
 * The error for a job that has more to do than fits before its worker has to
 * end: it is queued again like {@link ownershipLost}, for a worker with time.
 * The one that gave it back must not claim its kind any more.
 */
export function outOfTime(): RunnersPausedError {
  return new RunnersPausedError(
    "another fix round does not fit into this worker's time limit",
    new Date(0),
  );
}

/** An `ignored` outcome with a stable reason code, logged as `<event>` with that reason. */
export function ignore(
  ctx: HandlerContext,
  event: string,
  reason: string,
  summary: string,
): Outcome {
  ctx.log.event(event, { reason });
  return { kind: "ignored", summary, reason };
}

/**
 * The consent reason on a job that ended without consent. The job's own
 * reason stays `no-consent`. `hail decisions` reads this detail.
 */
export function consentBlockers(reason: string): NonNullable<Outcome["blockers"]> {
  return [{ id: "consent", detail: reason }];
}

/**
 * The pull request a job is about, from its thread key, or null for a job
 * that concerns no single pull request. Pure.
 *
 * Invariant: the thread key is the stored column both ingest paths build
 * the same way; nothing is taken from the payload, so a follow-up job needs
 * no routing fields and a hint can never redirect a handler.
 */
export function prOf(deps: HandlerDeps, job: Pick<Job, "threadKey">): PrRef | null {
  return prRefFromThreadKey(job.threadKey, deps.forges.defaultForgeId);
}

/**
 * Resolves what a job is about, or returns the outcome that ends it.
 *
 * Invariant: this is the first thing every handler does. A repository that
 * this installation does not own (the ownership lease and the routing, asked
 * through `mayAct`) or that is not configured ends the job before any forge
 * call and before any write to Hail's own state. The seam fails closed: a
 * throw is "not owned". When the repository is only not held right now, the
 * job goes back to the queue ({@link ownershipLost}): ended here, its work
 * would be lost without a word.
 *
 * A repository that sends events but is not configured is told apart from
 * one another instance owns, and is never silent: each event is logged as
 * `repo.unconfigured.warn` and counted. That is how an operator notices a missing
 * or misspelt entry.
 */
export async function scopeOf(
  deps: HandlerDeps,
  ctx: HandlerContext,
  event: string,
): Promise<Scope | Outcome> {
  const pr = prOf(deps, ctx.job);
  if (pr === null) return ignore(ctx, event, "no-thread", "the job names no pull request");
  const { repo } = pr;
  if (!deps.forges.ids().includes(repo.forgeId)) {
    return unconfigured(deps, ctx, repo, "the forge is not configured");
  }
  const settings = deps.settingsFor(repo);
  if (settings === null) {
    return unconfigured(deps, ctx, repo, "the repository is not configured");
  }
  const grant = await ownership(deps, repo);
  if (!grant.allowed) {
    if (grant.notNow === true) throw ownershipLost();
    return ignore(ctx, event, "not-owned", "this installation may not act on the repository");
  }
  const host = deps.forges.get(repo.forgeId);
  const permissions = askedOnce(deps.permissions(repo.forgeId));
  return { host, repo, pr, settings, epoch: grant.epoch, permissions, roles: new Map() };
}

function unconfigured(
  deps: HandlerDeps,
  ctx: HandlerContext,
  repo: RepoRef,
  summary: string,
): Outcome {
  // The forge is no metric label here: an id that is not configured is not from a closed set.
  deps.metrics.inc("hail_unconfigured_repo_events_total");
  ctx.log.event("repo.unconfigured.warn", { forge: repo.forgeId, repo: repo.slug });
  return { kind: "ignored", summary, reason: "repo-not-configured" };
}

/** True when {@link scopeOf} returned an outcome instead of a scope. */
export function isOutcome(value: Scope | Outcome): value is Outcome {
  return "kind" in value && "summary" in value;
}

/** The commit the base branch of a pull request points at now. A base branch that is gone throws. */
export async function baseTipOf(scope: Scope, pr: PullRequest): Promise<string> {
  const tip = await scope.host.repo.branchHead(scope.repo, pr.baseBranch);
  if (tip === null) throw new TransientError("the base branch of the pull request does not exist");
  return tip;
}

/** Reads the pull request fresh, or null when the forge says it does not exist. Other errors propagate. */
export async function readPr(scope: Scope): Promise<PullRequest | null> {
  try {
    return await scope.host.prs.get(scope.pr);
  } catch (error) {
    if (isHostError(error, "not_found")) return null;
    throw error;
  }
}

/**
 * Whether the pull request is in the merge queue now; undefined when the code
 * host has no queue. The answer about a pull request may leave it out, as
 * GitHub's does, and then the queue is asked. A failed read throws.
 */
export async function queuedNow(
  host: Pick<CodeHost, "mergeQueue">,
  pull: { readonly ref: PrRef; readonly inMergeQueue?: boolean | undefined },
): Promise<boolean | undefined> {
  if (pull.inMergeQueue !== undefined || host.mergeQueue === undefined) return pull.inMergeQueue;
  return (await host.mergeQueue.entry(pull.ref)) !== null;
}

/** What a notice job carries. Codes and host-written text only; never text from a pull request. */
export interface NoticeRequest {
  readonly kind: NoticeKind;
  /** Stable lowercase code; with the kind and the head it is the idempotency key. */
  readonly reason: string;
  readonly head: string;
  /** Host-written sentence saying why; still passed through the outbound guard when posted. */
  readonly detail: string;
  /** What stopped, in the words of the stop. Absent: the notice handler's sentence for the kind. */
  readonly what?: string;
  /** What a person can do about it. Absent: the notice handler's advice for the kind. */
  readonly actions?: readonly string[];
  /** Set for a no-change notice: the findings its text names, and the key of that set. */
  readonly distinguish?: string;
  readonly named?: Notice["named"];
  readonly epoch?: number;
}

/**
 * The `run.notice` job for one stop.
 *
 * Invariant: the dedupe key is the notice key: a stop that recurs at one head
 * yields one job, and the same stop at a new head is a new notice. A
 * no-change notice whose text names a different set of findings is a new job.
 */
export function noticeJob(threadKey: string, request: NoticeRequest): NewJob {
  const identity = noticeKey({
    kind: request.kind,
    reason: request.reason,
    head: request.head,
    ...(request.distinguish === undefined ? {} : { distinguish: request.distinguish }),
  });
  return {
    kind: "run.notice",
    threadKey,
    dedupeKey: `${threadKey}:run.notice:${identity}`,
    payload: {
      notice: request.kind,
      reason: request.reason,
      headSha: request.head,
      detail: request.detail,
      ...(request.what === undefined ? {} : { what: request.what }),
      ...(request.actions === undefined ? {} : { actions: [...request.actions] }),
      ...(request.distinguish === undefined ? {} : { distinguish: request.distinguish }),
      ...(request.named === undefined ? {} : { named: request.named }),
      ...(request.epoch === undefined ? {} : { epoch: request.epoch }),
    },
  };
}

/**
 * The job that posts the one notice of a stop, with everything the stop wrote.
 *
 * Invariant: whoever built a notice queues it with this function, so what a
 * person can do about a stop is never lost on the way to the pull request.
 */
export function stopJob(notice: Notice): NewJob {
  const { threadKey, kind, reason, head, why, what, actions } = notice;
  return noticeJob(threadKey, {
    ...{ kind, reason, head, detail: why, what, actions },
    ...(notice.distinguish === undefined ? {} : { distinguish: notice.distinguish }),
    ...(notice.named === undefined ? {} : { named: notice.named }),
    ...(notice.epoch === undefined ? {} : { epoch: notice.epoch }),
  });
}

/** The effect kind of a posted notice; the key is `noticeKey` and the row is bound to the head. */
export const NOTICE_EFFECT = "notice";

/** The effect kind recording that a terminal notice stands at a head (key: the head). Written by the notice handler. */
export const TERMINAL_NOTICE_EFFECT = "notice.terminal";

/**
 * The effect kind recording that no update of the branch gets any further at a head, because one ended in a
 * notice there or a limit was reached (key: the head). A row of its own: the first terminal notice keeps its row.
 */
export const UPDATE_ENDED_EFFECT = "update-ended";

/** Queued or claimed jobs of a thread other than the one running. */
export async function otherLiveJobs(deps: HandlerDeps, self: Job): Promise<Job[]> {
  const jobs = await deps.jobs.list({ threadKey: self.threadKey, states: ["queued", "claimed"] });
  return jobs.filter((job) => job.id !== self.id);
}

/** A forge actor as the authorization module names it. An actor without an id gets the empty one, which matches nothing. */
export function accountOf(actor: Actor): Account {
  return {
    id: actor.id ?? "",
    login: actor.login,
    ...(actor.isBot === undefined ? {} : { isBot: actor.isBot }),
  };
}

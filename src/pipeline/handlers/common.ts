import { SELF_WRITE_EVENT_KINDS } from "../../core/selfEvents.js";
import type { HandlerContext, Job, NewJob, Outcome } from "../../core/types.js";
import { isHostError, prRefFromThreadKey } from "../../forge/types.js";
import type { CodeHost, PrRef, PullRequest, RepoRef } from "../../forge/types.js";
import type { NoticeKind } from "../types.js";

import type { HandlerDeps, OwnershipGrant, RepoSettings } from "./deps.js";

/** What a handler knows after the checks every handler makes before reading anything else. */
export interface Scope {
  readonly host: CodeHost;
  readonly repo: RepoRef;
  readonly pr: PrRef;
  readonly settings: RepoSettings;
  /** The ownership epoch the job started under; `effect()` refuses to write under another. */
  readonly epoch: number | null;
}

/** Asks the ownership seam, failing closed: a throw or a malformed answer is "not allowed". */
export async function ownership(deps: HandlerDeps, repo: RepoRef): Promise<OwnershipGrant> {
  try {
    const grant = await deps.mayAct(repo);
    return grant.allowed === true ? grant : { allowed: false, epoch: null };
  } catch {
    return { allowed: false, epoch: null };
  }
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
 * throw is "not owned".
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
    return ignore(ctx, event, "repo-not-configured", "the forge is not configured");
  }
  const grant = await ownership(deps, repo);
  if (!grant.allowed) {
    return ignore(ctx, event, "not-owned", "this installation may not act on the repository");
  }
  const settings = deps.settingsFor(repo);
  if (settings === null) {
    return ignore(ctx, event, "repo-not-configured", "the repository is not configured");
  }
  return { host: deps.forges.get(repo.forgeId), repo, pr, settings, epoch: grant.epoch };
}

/** True when {@link scopeOf} returned an outcome instead of a scope. */
export function isOutcome(value: Scope | Outcome): value is Outcome {
  return "kind" in value && "summary" in value;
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

/** What a notice job carries. Codes and host-written text only; never text from a pull request. */
export interface NoticeRequest {
  readonly kind: NoticeKind;
  /** Stable lowercase code; with the kind and the head it is the idempotency key. */
  readonly reason: string;
  readonly head: string;
  /** Host-written sentence saying why; still passed through the outbound guard when posted. */
  readonly detail: string;
}

/**
 * The `run.notice` job for one stop.
 *
 * Invariant: the dedupe key is `(thread, kind, reason, head)`, the same
 * identity the effect ledger keys the post by: a stop that recurs at one
 * head yields one job, and the same stop at a new head is a new notice.
 */
export function noticeJob(threadKey: string, request: NoticeRequest): NewJob {
  return {
    kind: "run.notice",
    threadKey,
    dedupeKey: `${threadKey}:run.notice:${request.kind}:${request.reason}:${request.head}`,
    payload: {
      notice: request.kind,
      reason: request.reason,
      headSha: request.head,
      detail: request.detail,
    },
  };
}

/** The effect kind of a posted notice; the key is `noticeKey` and the row is bound to the head. */
export const NOTICE_EFFECT = "notice";

/** The effect kind recording that a terminal notice stands at a head (key: the head). Written by the notice handler. */
export const TERMINAL_NOTICE_EFFECT = "notice.terminal";

/** Queued or claimed jobs of a thread other than the one running. */
export async function otherLiveJobs(deps: HandlerDeps, self: Job): Promise<Job[]> {
  const jobs = await deps.jobs.list({ threadKey: self.threadKey, states: ["queued", "claimed"] });
  return jobs.filter((job) => job.id !== self.id);
}

/**
 * True when an event of a kind the bot's own writes produce names no author
 * at all (polled events do not). Such an event may be the echo of the bot's
 * own write, so it must not act as a trigger: the router still re-derives
 * the thread's state from the forge, which is safe whoever caused the event.
 * Reads the hints only to do less.
 */
export function mayBeOwnEcho(job: Pick<Job, "kind" | "payload">): boolean {
  if (!SELF_WRITE_EVENT_KINDS.includes(job.kind)) return false;
  const named = (value: unknown): boolean => typeof value === "string" && value !== "";
  return !named(job.payload["author"]) && !named(job.payload["authorId"]);
}

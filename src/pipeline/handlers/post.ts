import {
  RateLimitedError,
  RunnersPausedError,
  TransientError,
  isLeaseNotHeld,
} from "../../core/types.js";
import type { HandlerContext, NewJob } from "../../core/types.js";
import { HostError, RateLimited } from "../../forge/types.js";
import type { Comment, PrRef } from "../../forge/types.js";
import type { ConsentDecision } from "../consent/index.js";

import type { Scope } from "./common.js";
import type { HandlerDeps } from "./deps.js";
import { effect, EffectUnsettledError, SHADOW_FLAG, standingRow } from "./effect.js";
import type { OffAct } from "./offCommand.js";
import { requireAbsent } from "./postAbsent.js";

/**
 * Reads consent fresh and returns the decision only when it could be read.
 *
 * Invariant: fail closed without stranding. An unreadable answer is never
 * "granted" and never "withdrawn": the caller does nothing and the job is
 * retried (after the reset time when the forge stated one).
 *
 * @throws {RateLimitedError | TransientError} when consent could not be read.
 */
export async function readConsentOrRetry(deps: HandlerDeps, pr: PrRef): Promise<ConsentDecision> {
  return readableOrRetry(await deps.readConsent(pr));
}

/** Returns a decision that was read, and throws a retryable error for one that could not be. */
function readableOrRetry(consent: ConsentDecision): ConsentDecision {
  if (consent.reason === "rate-limited" && consent.retryAt !== undefined) {
    throw new RateLimitedError("consent could not be read: rate limited", consent.retryAt);
  }
  if (consent.reason === "unreadable" || consent.reason === "rate-limited") {
    throw new TransientError(`consent could not be read (${consent.detail ?? "unreadable"})`);
  }
  return consent;
}

/** Thrown by {@link requireConsent}: the pull request is no longer opted in. Not a failure. */
export class ConsentWithdrawnError extends Error {
  constructor(readonly consent: ConsentDecision) {
    super(`the pull request is not opted in (${consent.reason})`);
    this.name = "ConsentWithdrawnError";
  }
}

/**
 * The check a handler makes immediately before each state change: consent
 * re-read from the forge, now.
 *
 * Invariant: returns only when consent was read and is granted. Withdrawn
 * consent throws {@link ConsentWithdrawnError} (the caller stands the thread
 * down); an unreadable answer throws a retryable error, as in
 * {@link readConsentOrRetry}.
 */
export async function requireConsent(deps: HandlerDeps, pr: PrRef): Promise<void> {
  const consent = await readConsentOrRetry(deps, pr);
  if (!consent.granted) throw new ConsentWithdrawnError(consent);
}

/**
 * An `off` was found that nobody acted on, and is on record now. `act` ends
 * the thread by it. `followOff`, which wraps every handler, answers in this job.
 * Where that fails, `job` answers, because the event may be lost.
 */
export class OffFoundError extends ConsentWithdrawnError {
  constructor(
    consent: ConsentDecision,
    /** Null when the repository may not be written to now: then only the job is left. */
    readonly act: OffAct | null,
    /** Handles the comment, whose event may be lost. */
    readonly job: NewJob,
  ) {
    super(consent);
    this.name = "OffFoundError";
  }
}

/**
 * Ends the current step when a comment says `off` and nobody acted on it.
 *
 * One reading of the comments, the same one a push makes, and after them one
 * of consent. Call it only when the write is not the one answer to an `off`.
 * An author's role that cannot be read pauses the job. Comments that cannot be
 * read are the same as consent that cannot be read: the job comes back.
 *
 * @returns consent as it was read after the comments
 * @throws {OffFoundError} an `off` that counts, now on record
 * @throws {RunnersPausedError} the author's role could not be read
 * @throws {RateLimitedError | TransientError} the comments could not be read
 */
export async function stopIfOff(
  deps: HandlerDeps,
  ctx: HandlerContext,
  scope: Pick<Scope, "settings" | "pr">,
  threadKey: string,
): Promise<ConsentDecision> {
  // Loaded on the call, not at the top. This module is imported while shared.ts
  // is still starting, and runWatch.ts reaches back into that module.
  const { endOnOff } = await import("./runWatch.js");
  try {
    return await endOnOff(deps, ctx, { settings: scope.settings, pr: scope.pr }, threadKey);
  } catch (error) {
    if (error instanceof OffFoundError || error instanceof RunnersPausedError) throw error;
    if (isLeaseNotHeld(error)) throw error;
    if (error instanceof RateLimited) {
      throw new RateLimitedError("comments could not be read: rate limited", error.resetAt);
    }
    if (error instanceof HostError) throw new TransientError("comments could not be read");
    throw error;
  }
}

/** One comment the host posts at most once. */
export interface OncePost {
  readonly threadKey: string;
  readonly effectKind: string;
  readonly effectKey: string;
  /** The head the post is about, so a trusted retry can clear it. */
  readonly head?: string;
  /** The final text, already through the outbound guard. */
  readonly body: string;
  /**
   * Recognises this post among the pull request's comments when an earlier
   * attempt's outcome is unknown. Only called for comments whose author is
   * the bot's own account, by account id.
   */
  readonly isThisPost: (comment: Comment) => boolean;
  /**
   * Set only for the one answer to an `off` (ADR 0013): it is posted although
   * that comment ended consent. Any other end of consent still withholds it.
   */
  readonly afterOff?: true;
  /** Asked last, when the write's turn comes. It throws when the post is not wanted any more, and must send nothing. */
  readonly wanted?: () => Promise<void>;
  /** The same post under the key an earlier version of Hail kept it by, if that key was less exact. */
  readonly earlier?: EarlierPost;
}

/** A post an earlier version made under another effect key. */
export interface EarlierPost {
  readonly effectKey: string;
  /**
   * Whether that post stands for this one. `own` holds the bodies of the bot's
   * comments on the pull request; `confirmed` says the ledger knows it was posted.
   */
  readonly stands: (own: readonly string[], confirmed: boolean) => boolean;
}

/**
 * How {@link postOnce} ended. `posted`: this call posted it. `already`: it
 * was posted before (recorded, or found by reading the comments back).
 * `no-consent`: the pull request is not opted in now. `shadowed`: shadow
 * mode logged the post and sent nothing. `not-owned`: the repository is no
 * longer this installation's. Only `posted` and `already` mean a comment exists.
 */
export type PostResult = "posted" | "already" | "no-consent" | "shadowed" | "not-owned";

/**
 * Posts a comment at most once across every worker, retry and duplicate job.
 *
 * Invariants:
 * - Consent is re-read immediately before the post and again when its turn
 *   to leave comes. The second look reads the comments too: an `off` that
 *   counts and that nobody acted on ends the post, and nothing is posted.
 *   The one answer to that `off` (`afterOff`) is the exception.
 *   Comments that cannot be read, or an author whose role cannot be read,
 *   send the job back and the work already done is kept.
 * - The write goes through {@link effect}: keyed in the effect ledger, fenced
 *   by the job's lease, held back in shadow mode.
 * - A post whose outcome is unknown (the request may have left, then an
 *   error or a crash) is never repeated blind: the comments are read back,
 *   and only a comment written by the bot's own account id counts as proof.
 *   A marker anyone can type proves nothing by itself. That it is missing
 *   counts only after two spaced reads ({@link requireAbsent}).
 * - A post an earlier version made under its own key ({@link EarlierPost}) is
 *   not made again. A row of that key that was recorded in shadow mode stands
 *   for nothing, because nothing was posted.
 */
export async function postOnce(
  deps: HandlerDeps,
  ctx: HandlerContext,
  scope: Scope,
  post: OncePost,
): Promise<PostResult> {
  const requireGrant = (consent: ConsentDecision): void => {
    const answers = post.afterOff === true && consent.reason === "opted-out";
    if (!consent.granted && !answers) throw new ConsentWithdrawnError(consent);
  };
  /** When the write's turn comes. The comments are read only here, because an `off` may come while it waits. */
  const mayLeave = async (): Promise<void> => {
    requireGrant(
      post.afterOff === true
        ? await readConsentOrRetry(deps, scope.pr)
        : readableOrRetry(await stopIfOff(deps, ctx, scope, post.threadKey)),
    );
    await post.wanted?.();
  };
  try {
    requireGrant(await readConsentOrRetry(deps, scope.pr));
    return await postWith(deps, ctx, scope, post, mayLeave);
  } catch (error) {
    // The step that wraps this job records the stop and answers it. Mapping it
    // to "no-consent" here would leave the `off` on record and unanswered.
    if (error instanceof OffFoundError) throw error;
    if (error instanceof ConsentWithdrawnError) return "no-consent";
    throw error;
  }
}

/** {@link postOnce} after its first look at consent. `mayLeave` looks again. */
async function postWith(
  deps: HandlerDeps,
  ctx: HandlerContext,
  scope: Scope,
  post: OncePost,
  mayLeave: () => Promise<void>,
): Promise<PostResult> {
  const target = { kind: "pr" as const, ...scope.pr };
  const selfIds = deps.self(scope.repo.forgeId).accountIds.filter((id) => id !== "");
  const key = {
    threadKey: post.threadKey,
    kind: post.effectKind,
    key: post.effectKey,
    ...(post.head === undefined ? {} : { head: post.head }),
    text: post.body,
  };
  const isOwn = ({ author: { id } }: Comment): boolean => id !== undefined && selfIds.includes(id);
  const ownComments = async (): Promise<Comment[]> =>
    (await scope.host.comments.list(target)).filter(isOwn);
  if (post.earlier !== undefined) {
    const row = await standingRow(deps, scope, { ...key, key: post.earlier.effectKey });
    if (row !== null && row.state !== "reserved" && row.detail?.[SHADOW_FLAG] !== true) {
      const own = (await ownComments()).map((comment) => comment.body);
      if (post.earlier.stands(own, row.state === "confirmed")) return "already";
    }
  }
  const result = await effect(
    deps,
    ctx,
    scope,
    key,
    () => scope.host.comments.post(target, post.body),
    async () => {
      const comments = await scope.host.comments.list(target);
      if (comments.filter(isOwn).some(post.isThisPost)) return { happened: true };
      await requireAbsent(deps, key);
      // It is there, and the code host does not say whose it is: neither found nor absent.
      const unnamed = comments.filter(({ author: { id } }) => id === undefined || id === "");
      if (unnamed.some(post.isThisPost)) throw new EffectUnsettledError(key.kind);
      return { happened: false };
    },
    mayLeave,
  );
  if (result.status === "done") return "posted";
  return result.status;
}

import type { JobKind } from "../../core/types.js";
import { tagHint } from "../notices.js";
import type { Notice, StopKind } from "../types.js";
import type {
  MergeCapabilities,
  MergeConfig,
  MergeFacts,
  MergeRead,
  MergeRefusal,
} from "./types.js";

/** Everything a precondition may look at. */
export interface PreconditionContext {
  readonly facts: MergeFacts;
  readonly config: MergeConfig;
  readonly capabilities: MergeCapabilities;
  readonly now: Date;
}

/** One condition of the merge, checked in order. Returns null when it holds. */
export interface MergePrecondition {
  readonly id: string;
  check(ctx: PreconditionContext): MergeRefusal | null;
}

/** The text of a notice. */
export interface Say {
  readonly what: string;
  readonly why: string;
  readonly actions: readonly string[];
}

/** Optional parts of a refusal. */
export interface RefusalExtra {
  readonly routeTo?: JobKind;
  readonly retryAt?: Date | null;
  readonly say?: Say;
}

/**
 * Builds a refusal. A notice is attached exactly when `say` is given; it is
 * bound to the thread, the expected head and the reason.
 *
 * Invariant: a `park` built here must post its notice now (`say`). A park
 * that says nothing now is built by {@link parkUntil}, which gives it an
 * expiry and the notice for that expiry; a silent park with neither would
 * wait for ever on an event that may never come, so it throws.
 */
export function refusal(
  ctx: PreconditionContext,
  predicate: string,
  reason: string,
  stop: StopKind,
  extra: RefusalExtra = {},
): MergeRefusal {
  if (stop === "park" && extra.say === undefined) {
    throw new TypeError(`a park (${reason}) needs a notice now or an expiry; use parkUntil`);
  }
  const notice: Notice | null =
    extra.say === undefined
      ? null
      : {
          kind: "gate-blocked",
          threadKey: ctx.facts.threadKey,
          head: ctx.facts.expectedHead,
          reason,
          ...extra.say,
        };
  return {
    kind: "refusal",
    predicate,
    reason,
    stop,
    ...(extra.routeTo === undefined ? {} : { routeTo: extra.routeTo }),
    ...(extra.retryAt === undefined || extra.retryAt === null ? {} : { retryAt: extra.retryAt }),
    notice,
  };
}

/**
 * Parks quietly while an awaited event can still come, and tells a person
 * once it has not.
 *
 * The wait is measured from when the head was first seen (`headSince`), so
 * evaluating the same head again never moves the expiry; when that time is
 * unknown it runs from now. Before the expiry the result is a `park` with
 * `expiresAt` and the `onExpiry` notice for the wait store. At or after it,
 * the result is a `refuse` carrying that notice at once, under the reason
 * `<reason>-expired`.
 */
export function parkUntil(
  ctx: PreconditionContext,
  predicate: string,
  reason: string,
  waitMs: number,
  say: Say,
): MergeRefusal {
  const since = ctx.facts.headSince?.getTime();
  const start = since === undefined || Number.isNaN(since) ? ctx.now.getTime() : since;
  const limit = Number.isFinite(waitMs) ? Math.max(0, waitMs) : 0;
  const expiresAt = new Date(start + limit);
  const expired = `${reason}-expired`;
  const onExpiry: Notice = {
    kind: "gate-blocked",
    threadKey: ctx.facts.threadKey,
    head: ctx.facts.expectedHead,
    reason: expired,
    ...say,
  };
  if (ctx.now.getTime() >= expiresAt.getTime()) {
    return { kind: "refusal", predicate, reason: expired, stop: "refuse", notice: onExpiry };
  }
  return { kind: "refusal", predicate, reason, stop: "park", notice: null, expiresAt, onExpiry };
}

/** The opening line of a notice for a merge that did not happen. */
export const NOT_MERGED = "The pull request was not merged.";

/**
 * What helps when a fact could not be read. The advice to try again is a
 * sentence of its own, here and in every text of the merge: `withoutRetry`
 * takes out exactly that one where a limit rules the retry out.
 */
export function unreadActions(retryTag: string): readonly string[] {
  return [
    "Check the code host's status and the bot's permissions.",
    `Comment ${tagHint(retryTag)} once the problem is fixed; Hail reads everything again.`,
  ];
}

/**
 * A fact that could not be read. A rate limit or a transient failure means
 * "not now": retry without a notice (the worker bounds the retries and a
 * job that exhausts them fails with its own notice). Only a lasting failure
 * stops with a notice here. Either way the merge does not happen: it never
 * rests on a fact nobody could read.
 */
export function unread(
  ctx: PreconditionContext,
  predicate: string,
  subject: string,
  read: { readonly ok: false; readonly why: "unreadable" | "rate-limited" | "transient" },
): MergeRefusal {
  if (read.why === "rate-limited")
    return refusal(ctx, predicate, `${predicate}-rate-limited`, "retry");
  if (read.why === "transient") return refusal(ctx, predicate, `${predicate}-transient`, "retry");
  return refusal(ctx, predicate, `${predicate}-unreadable`, "refuse", {
    say: {
      what: NOT_MERGED,
      why: `Hail could not read ${subject}, and does not merge on a fact it could not read.`,
      actions: unreadActions(ctx.config.retryTag),
    },
  });
}

/** Runs `then` on a readable value, or reports the unreadable one. */
export function need<T>(
  ctx: PreconditionContext,
  predicate: string,
  subject: string,
  read: MergeRead<T>,
  then: (value: T) => MergeRefusal | null,
): MergeRefusal | null {
  return read.ok ? then(read.value) : unread(ctx, predicate, subject, read);
}

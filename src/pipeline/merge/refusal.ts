import type { JobKind } from "../../core/types.js";
import type { Notice, Readable, StopKind } from "../types.js";
import type { MergeCapabilities, MergeConfig, MergeFacts, MergeRefusal } from "./types.js";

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

/** Optional parts of a refusal. */
export interface RefusalExtra {
  readonly routeTo?: JobKind;
  readonly retryAt?: Date | null;
  readonly say?: {
    readonly what: string;
    readonly why: string;
    readonly actions: readonly string[];
  };
}

/**
 * Builds a refusal. A notice is attached exactly when `say` is given; it is
 * bound to the thread, the expected head and the reason.
 */
export function refusal(
  ctx: PreconditionContext,
  predicate: string,
  reason: string,
  stop: StopKind,
  extra: RefusalExtra = {},
): MergeRefusal {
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

/** The opening line of a notice for a merge that did not happen. */
export const NOT_MERGED = "The pull request was not merged.";

/**
 * A fact that could not be read. A rate limit means "not now": retry without
 * a notice. Anything else stops with a notice, because a merge must never
 * rest on a fact nobody could read.
 */
export function unread(
  ctx: PreconditionContext,
  predicate: string,
  subject: string,
  read: { readonly ok: false; readonly why: "unreadable" | "rate-limited" },
): MergeRefusal {
  if (read.why === "rate-limited")
    return refusal(ctx, predicate, `${predicate}-rate-limited`, "retry");
  return refusal(ctx, predicate, `${predicate}-unreadable`, "refuse", {
    say: {
      what: NOT_MERGED,
      why: `Hail could not read ${subject}, and does not merge on a fact it could not read.`,
      actions: [
        "Check the code host's status and the bot's permissions.",
        "Ask for a retry once the problem is fixed; Hail reads everything again.",
      ],
    },
  });
}

/** Runs `then` on a readable value, or reports the unreadable one. */
export function need<T>(
  ctx: PreconditionContext,
  predicate: string,
  subject: string,
  read: Readable<T>,
  then: (value: T) => MergeRefusal | null,
): MergeRefusal | null {
  return read.ok ? then(read.value) : unread(ctx, predicate, subject, read);
}

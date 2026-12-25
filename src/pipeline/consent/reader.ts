import { TransientError } from "../../core/types.js";
import { RateLimited, isHostError } from "../../forge/types.js";
import type { Comment, ConsentGrant, ConsentPolicy } from "../../forge/types.js";
import type { PrRef, PullRequest, Target } from "../../forge/types.js";
import type { Readable } from "../types.js";
import { readable, unreadable } from "../types.js";
import { deriveCommandConsent } from "./command.js";
import { evaluateConsent } from "./evaluate.js";
import type { CommandConsentRecord, CommandConsentStore } from "./types.js";
import type { ConsentContext, ConsentDecision } from "./types.js";
import { consentFactsFrom, isTrustedAccount } from "./types.js";

/** What the consent reader needs. Narrow on purpose: one forge read and, for `command`, one store read. */
export interface ConsentReaderDeps extends ConsentContext {
  readonly policy: ConsentPolicy;
  /** Reads the pull request from the forge (`CodeHost.prs.get`). */
  getPr(pr: PrRef): Promise<PullRequest>;
  /** The thread key of a pull request (`threadKeyFor` with the default forge bound). */
  threadKeyOf(pr: PrRef): string;
  /** Required for `command` consent; without it that mode reads as unreadable. */
  readonly commandStore?: CommandConsentStore;
  /**
   * Who applied a label that is on the pull request now
   * (`EditHistory.labelAppliedBy`). Required for `label` consent; without it
   * that mode reads as unreadable and grants nothing.
   */
  labelAppliedBy?(target: Target, label: string): Promise<ConsentGrant | null>;
}

/**
 * Reads consent for a pull request, fresh, every time it is called. Never
 * throws: a failed read is a decision with `granted: false`.
 */
export type ConsentReader = (pr: PrRef) => Promise<ConsentDecision>;

interface Failure {
  readonly read: Readable<never>;
  readonly retryAt?: Date;
  readonly lasting?: true;
}

function failureOf(err: unknown, what: string): Failure {
  if (err instanceof RateLimited) {
    return { read: unreadable("rate-limited", `${what}: rate limited`), retryAt: err.resetAt };
  }
  const kind = isHostError(err) ? err.kind : "error";
  const read = unreadable("unreadable", `${what}: ${kind}`);
  return isHostError(err) && err.retryClass === "fatal" ? { read, lasting: true } : { read };
}

/** The decision with what is known about the failed read behind it. */
function after(decision: ConsentDecision, failure: Omit<Failure, "read">): ConsentDecision {
  const { retryAt, lasting } = failure;
  return {
    ...decision,
    ...(retryAt === undefined ? {} : { retryAt }),
    ...(lasting === undefined ? {} : { lasting }),
  };
}

/**
 * Builds a {@link ConsentReader}.
 *
 * Invariants:
 * - No cache. Each call reads the pull request again, so consent withdrawn a
 *   moment ago is seen by the next side effect.
 * - The author allowlist is applied before the command store is consulted
 *   and before the forge is asked who applied the label. It is applied to
 *   the author's stable account id; an author the forge reported without one
 *   is not trusted and no further read is made.
 * - Under `label`, who applied the label is read from the forge on every
 *   call, and only when the label is present. It is never taken from an event.
 * - Every failure (forge error, rate limit, store error, stale command state)
 *   yields "no consent"; a rate limit keeps its reset time in `retryAt`.
 */
export function createConsentReader(deps: ConsentReaderDeps): ConsentReader {
  const { policy } = deps;
  return async (pr) => {
    let pull: PullRequest;
    try {
      pull = await deps.getPr(pr);
    } catch (err) {
      const failure = failureOf(err, "pull request");
      return after(evaluateConsent(policy, consentFactsFrom(failure.read), deps), failure);
    }
    const pullRead = readable(pull);
    const authorTrusted = isTrustedAccount(deps, pull.author);
    if (policy.mode === "label" && authorTrusted) {
      if (!pull.labels.includes(policy.label)) {
        return evaluateConsent(policy, consentFactsFrom(pullRead), deps);
      }
      const grant = await readLabelGrant(deps, pr, policy.label);
      const decision = evaluateConsent(
        policy,
        consentFactsFrom(pullRead, undefined, grant.read),
        deps,
      );
      return after(decision, grant);
    }
    if (policy.mode !== "command" || !authorTrusted) {
      return evaluateConsent(policy, consentFactsFrom(pullRead), deps);
    }
    const command = await readCommandState(deps.commandStore, deps.threadKeyOf(pr));
    return evaluateConsent(policy, consentFactsFrom(pullRead, command), deps);
  };
}

async function readLabelGrant(
  deps: ConsentReaderDeps,
  pr: PrRef,
  label: string,
): Promise<Omit<Failure, "read"> & { readonly read: Readable<ConsentGrant | null> }> {
  if (deps.labelAppliedBy === undefined) {
    return { read: unreadable("unreadable", "label grant: the forge cannot say who applied it") };
  }
  try {
    return { read: readable(await deps.labelAppliedBy({ kind: "pr", ...pr }, label)) };
  } catch (err) {
    return failureOf(err, "label grant");
  }
}

async function readCommandState(
  store: CommandConsentStore | undefined,
  threadKey: string,
): Promise<Readable<CommandConsentRecord | null>> {
  if (store === undefined) return unreadable("unreadable", "command store: not configured");
  try {
    const entry = await store.get(threadKey);
    if (entry.stale) return unreadable("unreadable", "command store: refresh in progress");
    return readable(entry.record);
  } catch {
    return unreadable("unreadable", "command store: error");
  }
}

/** Result of {@link withConsent}: the effect's value, or the decision that withheld it. */
export type ConsentGuarded<T> =
  | { readonly ran: true; readonly value: T }
  | { readonly ran: false; readonly decision: ConsentDecision };

/**
 * Check-then-act for one side effect: reads consent now and runs `effect`
 * only if it is granted. Wrap each side effect separately; one check does not
 * cover two effects.
 */
export async function withConsent<T>(
  read: ConsentReader,
  pr: PrRef,
  effect: () => Promise<T>,
): Promise<ConsentGuarded<T>> {
  const decision = await read(pr);
  if (!decision.granted) return { ran: false, decision };
  return { ran: true, value: await effect() };
}

/** What a command-consent refresh needs. */
export interface CommandRefreshDeps extends ConsentContext {
  readonly policy: ConsentPolicy;
  readonly store: CommandConsentStore;
  /** Every comment of the pull request, oldest first, or a thrown `HostError` (`Comments.list`). */
  listComments(target: Target): Promise<Comment[]>;
  threadKeyOf(pr: PrRef): string;
}

/**
 * Recomputes the stored `command` consent of a pull request from its comments.
 * Run it when a comment is created, edited or deleted on a pull request whose
 * policy is `command`. Returns the record now in force, or null.
 *
 * The entry is marked stale before the comments are read and cleared only by
 * the final write, so if the read fails (the error is rethrown for the job's
 * retry policy) consent stays closed until a later refresh succeeds. Under
 * any other policy this does nothing.
 *
 * @throws {TransientError} when a newer refresh began meanwhile. Nothing was
 * stored, and the job is retried on what the comments say then.
 */
export async function refreshCommandConsent(
  deps: CommandRefreshDeps,
  pr: PrRef,
): Promise<CommandConsentRecord | null> {
  if (deps.policy.mode !== "command") return null;
  const threadKey = deps.threadKeyOf(pr);
  const generation = await deps.store.markStale(threadKey);
  const comments = await deps.listComments({ kind: "pr", ...pr });
  const record = deriveCommandConsent(deps.policy, threadKey, comments, deps);
  if (!(await deps.store.set(threadKey, record, generation))) {
    throw new TransientError("a newer consent refresh began while this one ran");
  }
  return record;
}

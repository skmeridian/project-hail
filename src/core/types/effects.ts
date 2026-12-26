import type { Lease } from "./jobs.js";
import type { JsonObject } from "./json.js";

/**
 * How far a side effect got. The states only move forward:
 *
 * - `reserved`: the key is taken; nothing has been sent yet. Safe to release.
 * - `attempted`: the request may have left the process. The outcome is
 *   UNKNOWN until a read confirms it; an error here does not mean "failed".
 * - `confirmed`: the effect is known to have happened.
 */
export type EffectState = "reserved" | "attempted" | "confirmed";

/** One row of the effect table. */
export interface EffectRecord {
  readonly threadKey: string;
  readonly kind: string;
  readonly key: string;
  readonly state: EffectState;
  /** The head the effect is about, when it is bound to one (notices are). */
  readonly head: string | null;
  readonly detail: JsonObject | null;
  readonly updatedAt: Date;
  /** When this was read, by the same clock as `updatedAt`: the difference is the age of the row. */
  readonly readAt: Date;
}

/** The field of an attempt's detail that says whether its request left. Absent: nobody can say. */
export const LEFT_FIELD = "left";

/** True when it is certain that the request of this attempt never left. A row without the field may have left. Pure. */
export function neverLeft(row: Pick<EffectRecord, "state" | "detail"> | null): boolean {
  return row?.state === "attempted" && row.detail?.[LEFT_FIELD] === false;
}

/** What a read of the source of truth says about an effect whose outcome is unknown. */
export type EffectProbe<T> =
  { readonly happened: true; readonly value?: T } | { readonly happened: false };

/** Options for {@link EffectStore.once}. */
export interface OnceOptions<T> {
  /**
   * The caller's job lease. The effect is fenced by it: the store marks the
   * effect `attempted` only while the lease still matches, in one statement.
   * A worker whose job was reaped or superseded therefore never starts the
   * write, and the call returns `{ ran: false, leaseLost: true }`. Every
   * handler passes its lease; omitting it is deprecated (contract v1).
   */
  readonly lease?: Lease;
  /** The head the effect is bound to, so {@link EffectLedger.clearHead} can find it. */
  readonly head?: string;
  /**
   * Reads the source of truth (find the comment by its marker, read the merge
   * state, read the branch head) to settle an `attempted` effect. Called
   * instead of `fn` when an earlier attempt left the outcome unknown; `fn`
   * runs again only when the probe answers `happened: false`.
   */
  readonly probe?: () => Promise<EffectProbe<T>>;
}

/**
 * Result of {@link EffectStore.once}. `ran: false` means this call did not run
 * `fn`; `state` then says why, when the store reports it: `confirmed` (done
 * earlier), `attempted` (unknown outcome and no probe to settle it: do not
 * repeat the write) or `reserved` (another worker holds it right now).
 */
export type OnceResult<T> =
  | { readonly ran: true; readonly value: T }
  | { readonly ran: false; readonly state?: EffectState; readonly leaseLost?: true };

/**
 * Durable idempotency for side effects, keyed by `(threadKey, kind, key)`.
 * This table, not a comment marker on the pull request, is the record that a
 * side effect happened; a duplicated or repeated job therefore cannot post a
 * second notice, summon a reviewer twice or merge twice.
 */
export interface EffectStore {
  /**
   * Runs `fn` at most once per key across all workers. The key is reserved
   * atomically, then marked `attempted` immediately before `fn` runs, and
   * `confirmed` when `fn` returns.
   *
   * If `fn` throws, the error propagates and the effect STAYS `attempted`: a
   * write that errored after the request was sent may still have happened, so
   * the reservation is not released. The only exception is an error thrown as
   * {@link EffectNotSentError}, which states that nothing left the process and
   * releases the key. A later call settles an `attempted` effect through
   * `options.probe` and never repeats the write blind.
   *
   * (Contract v1 said "if `fn` throws, the reservation is released". That
   * behaviour is deprecated because it turns an unknown outcome into a
   * duplicate write.)
   */
  once<T>(
    threadKey: string,
    kind: string,
    key: string,
    fn: () => Promise<T>,
    options?: OnceOptions<T>,
  ): Promise<OnceResult<T>>;

  /** True when the effect is recorded as done. */
  has(threadKey: string, kind: string, key: string): Promise<boolean>;

  /**
   * Records, as `confirmed`, an effect that happened outside {@link once}:
   * one the caller has just proved by reading the forge (the comment exists,
   * the merge happened).
   *
   * The table is the record; a marker in a comment is not. A marker is text
   * on the pull request and anyone who can comment can write one, so a marker
   * alone never justifies this call. Evidence found through a marker counts
   * only when BOTH hold: the forge reports the bot's own account id (not a
   * login, which can be imitated or renamed) as the author and last editor of
   * the comment that carries it, and the comment was re-read from the forge
   * in this job, not taken from an event payload.
   *
   * @returns true when newly recorded, false when it already existed.
   */
  record(threadKey: string, kind: string, key: string, detail?: JsonObject): Promise<boolean>;
}

/**
 * Thrown by the function given to {@link EffectStore.once} to state that the
 * write was never sent (a local validation failed, the connection was refused
 * before any byte left). Only then may the store release the reservation.
 * Any other error leaves the effect `attempted`.
 */
export class EffectNotSentError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "EffectNotSentError";
  }
}

/**
 * The effect store with its states visible, for code that must drive a write
 * step by step or repair one. Extends {@link EffectStore}; implementations
 * provide both.
 *
 * Invariant: no transition goes backwards except through `release` (only from
 * `reserved`, or after a probe proved the write did not happen) and
 * `clearHead` (only on a trusted human command).
 */
export interface EffectLedger extends EffectStore {
  /** Reads one effect, or null when the key was never reserved. */
  get(threadKey: string, kind: string, key: string): Promise<EffectRecord | null>;
  /**
   * The effects of one kind, in no particular order: all of one thread, or
   * those with one of the given keys in any thread (a commit can be in more
   * than one pull request).
   */
  list(
    kind: string,
    where: { readonly threadKey: string } | { readonly keys: readonly string[] },
  ): Promise<EffectRecord[]>;
  /**
   * Reserves the key. @returns `reserved: true` when this caller now holds it,
   * otherwise the existing record so the caller can probe instead of writing.
   */
  reserve(
    threadKey: string,
    kind: string,
    key: string,
    head?: string,
  ): Promise<
    { readonly reserved: true } | { readonly reserved: false; readonly existing: EffectRecord }
  >;
  /**
   * `reserved` -> `attempted`, written before the request is sent. With a
   * `lease` the transition applies only while the lease still matches.
   * @returns false when the row is not `reserved` or the lease is lost; the caller then sends nothing.
   *
   * `saysWhenLeaving`: the caller promises to call {@link markLeaving} directly
   * before the request. The row then tells an attempt that never left from one
   * that may have; without the promise every attempt may have.
   */
  markAttempted(
    threadKey: string,
    kind: string,
    key: string,
    lease?: Lease,
    saysWhenLeaving?: boolean,
  ): Promise<boolean>;
  /**
   * Records on an `attempted` row that its request leaves now, while the lease
   * still matches. May be repeated. @returns false when the lease or the row is
   * gone; the caller then sends nothing, and neither when it throws.
   */
  markLeaving(threadKey: string, kind: string, key: string, lease: Lease): Promise<boolean>;
  /**
   * Removes an `attempted` row whose caller promised to say when its request
   * leaves and never did ({@link neverLeft}). One statement, so of this and
   * {@link markLeaving} only one can win. Only while the lease of the job that asks still matches:
   * a job that lost its claim must not touch the attempt of the next holder.
   * @returns whether it was removed.
   */
  takeBackNeverLeft(threadKey: string, kind: string, key: string, lease: Lease): Promise<boolean>;
  /** -> `confirmed`, after the write returned or a read proved it. Idempotent. */
  confirm(threadKey: string, kind: string, key: string, detail?: JsonObject): Promise<void>;
  /**
   * Removes a reservation so the effect can run again. Allowed from
   * `reserved`, and from `attempted` only when `provenAbsent` is true (a read
   * showed the write did not happen). @returns false when nothing was removed.
   * With a `lease` it applies only while the lease still matches: a caller that knows it sent
   * nothing may say so for its own attempt, never for that of the next holder.
   */
  release(
    threadKey: string,
    kind: string,
    key: string,
    provenAbsent?: boolean,
    lease?: Lease,
  ): Promise<boolean>;
  /**
   * Removes the effects of one kind bound to `head`, so they can happen again.
   * Used when a trusted human `retry` command asks for another attempt at the
   * same head: the notice effect is cleared and a new stop can post a new
   * notice. @returns how many rows were removed.
   */
  clearHead(threadKey: string, kind: string, head: string): Promise<number>;
}

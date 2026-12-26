import { EffectNotSentError, LeaseLostError, TransientError } from "../../core/types.js";
import type {
  ClassifiedError,
  EffectProbe,
  EffectRecord,
  HandlerContext,
  JsonObject,
  ThreadFact,
} from "../../core/types.js";
import {
  LIVE_KEY_SUFFIX,
  onceWhenLive,
  SHADOW_EFFECT_FLAG,
  shadowText,
  writeModeOf,
} from "../../forge/writeGuard.js";
import type { CodeHost, RepoRef } from "../../forge/types.js";

import { withFurtherSendCheck } from "../../util/sendCheck.js";
import type { FurtherSendCheck } from "../../util/sendCheck.js";
import { ownership } from "./common.js";
import type { HandlerDeps } from "./deps.js";

/** Names one side effect: at most one per `(threadKey, kind, key)`, optionally bound to a head. */
export interface EffectKey {
  readonly threadKey: string;
  readonly kind: string;
  readonly key: string;
  /** The head the effect is about, so a trusted retry can clear it for that head. */
  readonly head?: string;
  /** The whole text the write sends. Kept on the row only when shadow mode holds the write back. */
  readonly text?: string;
}

/**
 * An earlier attempt of an effect has an unknown outcome and the caller has
 * no way to read it back. Fatal: retrying cannot settle it, so the job fails
 * at once and a human is told once.
 */
export class EffectUnsettledError extends Error implements ClassifiedError {
  readonly retryClass = "fatal" as const;
  constructor(kind: string) {
    super(`an earlier attempt of effect ${kind} has an unknown outcome and nothing can settle it`);
    this.name = "EffectUnsettledError";
  }
}

/**
 * How {@link effect} ended.
 *
 * - `done`: this call performed the write; `value` is what the forge returned.
 * - `already`: it was performed before (recorded, or proved by the probe).
 * - `shadowed`: the repository is in shadow mode. The write was logged as
 *   `effect.would` and nothing was sent. The effect IS recorded, flagged
 *   `shadow`, so the state moves exactly as it does live. There is no value:
 *   a stand-in result or id must never be stored as something real.
 * - `not-owned`: this installation no longer owns the repository. Nothing ran.
 */
export type EffectResult<T> =
  | { readonly status: "done"; readonly value: T }
  | { readonly status: "already" }
  | { readonly status: "shadowed" }
  | { readonly status: "not-owned" };

/**
 * The one path for a handler's forge write.
 *
 * Invariants:
 * - Ownership is asked again immediately before the write and fails closed:
 *   the write is sent only while this installation still holds the lease
 *   under the same fencing epoch the job started with.
 * - The write may wait behind others. When its turn comes, ownership is asked
 *   once more and then `wanted`, which throws when the write is not wanted any
 *   more. Nothing is sent or recorded then, and what `wanted` threw is thrown here.
 * - The write runs at most once per key across workers, retries and
 *   duplicate jobs, fenced by the job's lease (`onceWhenLive`).
 * - Shadow mode makes the SAME state transitions as live; only the outward
 *   write is withheld. The effect is recorded with `{ shadow: true }` and no
 *   forge id, a repeat answers `already`, and no stand-in value reaches the
 *   caller. A row recorded in shadow never stands for a real write: once the
 *   repository is live the effect runs for real (see {@link liveKeyOf}).
 *   A mode that changes during the write never turns a real attempt into a
 *   shadow row (`onceWhenLive` holds this rule).
 * - An effect whose earlier outcome is unknown is settled by `probe` (a read
 *   of the forge) and never repeated blind; without a probe it is not repeated.
 *
 * @throws {LeaseLostError} when the job's lease is gone; nothing was sent.
 * @throws {TransientError} when another worker holds the effect or changed it
 * at the same time; the job is retried.
 * @throws {EffectUnsettledError} when an earlier outcome is unknown and there is no `probe`.
 */
export async function effect<T>(
  deps: HandlerDeps,
  ctx: Pick<HandlerContext, "lease">,
  target: { readonly host: CodeHost; readonly repo: RepoRef; readonly epoch: number },
  key: EffectKey,
  fn: () => Promise<T>,
  probe?: () => Promise<EffectProbe<T>>,
  wanted?: () => Promise<void>,
): Promise<EffectResult<T>> {
  // Fenced: the write is sent only under the ownership epoch the job started with.
  const fenced = async (): Promise<boolean> => {
    const grant = await ownership(deps, target.repo);
    return grant.allowed && grant.epoch === target.epoch;
  };
  if (!(await fenced())) return { status: "not-owned" };
  let lost = false;
  let left = false;
  const unwanted: unknown[] = [];
  const refused = new Error("the write was not wanted any more when its turn came");
  const lastCheck: FurtherSendCheck = async (leaving, around) => {
    if (!leaving) return;
    try {
      await wanted?.();
    } catch (error) {
      unwanted.push(error);
      throw refused;
    }
    // After that read, which may take long: who owns the repository, and the job's claim last.
    lost = !(await fenced());
    if (lost) throw refused;
    if (wanted !== undefined) await around();
  };
  const result = await onceWhenLive(
    { host: target.host, repo: target.repo, effects: deps.effects },
    key,
    async () => {
      // Asked again after the key was reserved, immediately before the request leaves.
      if (!(await fenced())) {
        lost = true;
        throw new EffectNotSentError("the repository's ownership changed before the write");
      }
      try {
        return await withFurtherSendCheck(lastCheck, fn, () => {
          left = true;
        });
      } catch (error) {
        if (error !== refused) throw error;
        // An earlier request of the same write is out: only a read can tell how far it came.
        if (left) throw new TransientError(`${key.kind} stopped part way; settling later`);
        throw new EffectNotSentError(refused.message);
      }
    },
    {
      lease: ctx.lease,
      ...(key.head === undefined ? {} : { head: key.head }),
      ...(probe === undefined ? {} : { probe }),
    },
  ).catch((error: unknown) => {
    if (error instanceof EffectNotSentError) {
      if (lost) return null;
      if (unwanted.length > 0) throw unwanted[0];
    }
    throw error;
  });
  if (result === null) return { status: "not-owned" };
  if (result.ran) return { status: "done", value: result.value };
  if ("shadowed" in result) return { status: "shadowed" };
  if (result.leaseLost === true) throw new LeaseLostError();
  if (result.state === "confirmed") return { status: "already" };
  if (result.state === "attempted" && probe === undefined) throw new EffectUnsettledError(key.kind);
  throw new TransientError(`effect ${key.kind} is ${result.state ?? "pending"}; settling later`);
}

export { shadowText };

/** The flag on an effect row that was recorded in shadow mode: the write guard's, so there is one rule. */
export const SHADOW_FLAG = SHADOW_EFFECT_FLAG;

/**
 * Whether an effect row was recorded in shadow mode. Pure.
 *
 * Invariant: such a row says what would have happened; it never proves that anything was sent.
 */
export function isShadowRow(row: EffectRecord | null): boolean {
  return row?.detail?.[SHADOW_FLAG] === true;
}

/**
 * The key an effect is recorded under while the repository is live.
 *
 * Invariant: a row recorded in shadow mode never stands for a real write.
 * When the plain key holds a shadow row, the live effect uses a key of its
 * own, so it runs (once) for real after the repository goes live.
 */
export async function liveKeyOf(
  deps: { readonly effects: Pick<HandlerDeps["effects"], "get"> },
  key: EffectKey,
): Promise<string> {
  const row = await deps.effects.get(key.threadKey, key.kind, key.key);
  return isShadowRow(row) ? `${key.key}${LIVE_KEY_SUFFIX}` : key.key;
}

/**
 * Records a state transition that is not itself a forge write (a terminal
 * notice stands, an approval was given), the same way in shadow and live.
 *
 * Invariant: in shadow mode, or with writes off, the row carries `{ shadow: true }` and none of
 * `detail` that names a forge object; live rows never carry the flag.
 * Idempotent. Only a row this call reserved itself is confirmed. An
 * `attempted` row belongs to a write whose outcome is unknown: `probe` (a read
 * of the source of truth) settles it, and a write it proves is confirmed
 * without the shadow flag, because it was made for real.
 *
 * @throws {TransientError} when another worker holds the key; the job is retried.
 * @throws {EffectUnsettledError} when the key holds an unknown outcome and there is no `probe`.
 */
export async function markDone(
  deps: HandlerDeps,
  target: { readonly host: CodeHost; readonly repo: RepoRef },
  key: EffectKey,
  detail: JsonObject = {},
  probe?: () => Promise<EffectProbe<unknown>>,
): Promise<void> {
  // Writes that are off reach nobody either: what is recorded then never stands for a live state.
  const shadow = writeModeOf(target.host, target.repo) !== "live";
  const effectKey = shadow ? key.key : await liveKeyOf(deps, key);
  let taken = await deps.effects.reserve(key.threadKey, key.kind, effectKey, key.head);
  if (!taken.reserved && taken.existing.state === "attempted") {
    if (probe === undefined) throw new EffectUnsettledError(key.kind);
    if ((await probe()).happened) {
      await deps.effects.confirm(key.threadKey, key.kind, effectKey, detail);
      return;
    }
    // The read proved it did not happen: the key may be taken again, by whoever is first.
    await deps.effects.release(key.threadKey, key.kind, effectKey, true);
    taken = await deps.effects.reserve(key.threadKey, key.kind, effectKey, key.head);
  }
  if (!taken.reserved) {
    if (taken.existing.state === "confirmed") return;
    throw new TransientError(`effect ${key.kind} is held by another worker; settling later`);
  }
  const stored = shadow ? { ...detail, [SHADOW_FLAG]: true } : detail;
  await deps.effects.confirm(key.threadKey, key.kind, effectKey, stored);
}

/**
 * Records that `key` was held back: flagged as a shadow row, under the plain key.
 *
 * Invariant: the write mode is not asked, because the caller already knows
 * that nothing was sent. So a mode that changes in the meantime can never
 * turn the row into one that stands for a real write. Sends nothing. A row
 * that is confirmed or attempted already is left as it is.
 *
 * @throws {TransientError} when another worker holds the key; the job is retried.
 */
export async function recordShadow(
  deps: HandlerDeps,
  key: EffectKey,
  detail: JsonObject = {},
): Promise<void> {
  const taken = await deps.effects.reserve(key.threadKey, key.kind, key.key, key.head);
  if (!taken.reserved) {
    if (taken.existing.state !== "reserved") return;
    throw new TransientError(`effect ${key.kind} is held by another worker; settling later`);
  }
  const stored = { ...detail, [SHADOW_FLAG]: true };
  await deps.effects.confirm(key.threadKey, key.kind, key.key, stored);
}

/**
 * True when the effect or state named by `key` stands in the repository's
 * current mode: a live row always, a shadow row only while nothing is sent
 * (writes in shadow mode or off).
 */
export async function isDone(
  deps: HandlerDeps,
  target: { readonly host: CodeHost; readonly repo: RepoRef },
  key: EffectKey,
): Promise<boolean> {
  const row = await deps.effects.get(key.threadKey, key.kind, key.key);
  if (row === null || row.state !== "confirmed") return false;
  if (!isShadowRow(row)) return true;
  if (writeModeOf(target.host, target.repo) !== "live") return true;
  return deps.effects.has(key.threadKey, key.kind, `${key.key}${LIVE_KEY_SUFFIX}`);
}

/** What names the current mode of a repository for a ledger read or write. */
type ModeTarget = { readonly host: CodeHost; readonly repo: RepoRef };

/**
 * The ledger row that stands for `key` in the given mode, in any state, or
 * null: the shadow row counts only while in shadow mode, and the live row is
 * found wherever {@link liveKeyOf} put it.
 */
export async function rowInMode(
  effects: Pick<HandlerDeps["effects"], "get">,
  key: EffectKey,
  shadow: boolean,
): Promise<EffectRecord | null> {
  const row = await effects.get(key.threadKey, key.kind, key.key);
  if (!isShadowRow(row) || shadow) return row;
  return effects.get(key.threadKey, key.kind, `${key.key}${LIVE_KEY_SUFFIX}`);
}

/** {@link rowInMode} for the repository's current mode. */
export async function standingRow(
  deps: HandlerDeps,
  target: ModeTarget,
  key: EffectKey,
): Promise<EffectRecord | null> {
  return rowInMode(deps.effects, key, writeModeOf(target.host, target.repo) === "shadow");
}

/**
 * Stores a fact about a thread (when a head was first seen) under `key`.
 *
 * Invariant: the first stored fact wins and is never moved by a later call.
 * In shadow mode the row is flagged, so a clock that ran in shadow does not
 * count against a deadline once the repository is live.
 */
export async function recordFact(
  deps: HandlerDeps,
  target: ModeTarget,
  key: EffectKey,
  detail: JsonObject,
): Promise<void> {
  const fact = await factOf(deps, target, key, detail);
  // Reserved first so the row is bound to the head: a trusted retry can clear it (`clearHead`).
  await deps.effects.reserve(key.threadKey, fact.kind, fact.key, fact.head);
  await deps.effects.record(key.threadKey, fact.kind, fact.key, fact.detail);
}

/**
 * The row that {@link recordFact} would store, for a caller that stores it in
 * a transaction of its own (`JobStore.enqueueIfIdle`). Stores nothing.
 */
export async function factOf(
  deps: HandlerDeps,
  target: ModeTarget,
  key: EffectKey,
  detail: JsonObject,
): Promise<ThreadFact> {
  const shadow = writeModeOf(target.host, target.repo) === "shadow";
  return {
    kind: key.kind,
    ...(key.head === undefined ? {} : { head: key.head }),
    key: shadow ? key.key : await liveKeyOf(deps, key),
    detail: shadow ? { ...detail, [SHADOW_FLAG]: true } : detail,
  };
}

/**
 * Puts `detail` on an effect that `effect()` just settled, under the key that
 * stands in the current mode.
 *
 * Invariant: the flag stays as `effect()` left it. In shadow mode that may
 * have settled a write that was sent for real before the mode changed.
 */
export async function describeEffect(
  deps: HandlerDeps,
  target: ModeTarget,
  key: EffectKey,
  detail: JsonObject,
): Promise<void> {
  const shadow = writeModeOf(target.host, target.repo) === "shadow";
  const effectKey = shadow ? key.key : await liveKeyOf(deps, key);
  const row = await deps.effects.get(key.threadKey, key.kind, effectKey);
  const sent = !shadow || (row?.state === "confirmed" && !isShadowRow(row));
  const stored = sent ? detail : { ...detail, [SHADOW_FLAG]: true };
  await deps.effects.confirm(key.threadKey, key.kind, effectKey, stored);
}

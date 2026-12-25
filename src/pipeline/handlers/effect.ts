import { EffectNotSentError, LeaseLostError, TransientError } from "../../core/types.js";
import type {
  ClassifiedError,
  EffectProbe,
  EffectRecord,
  HandlerContext,
  JsonObject,
} from "../../core/types.js";
import { LIVE_KEY_SUFFIX, onceWhenLive, SHADOW_EFFECT_FLAG } from "../../forge/writeGuard.js";
import type { WriteMode } from "../../forge/writeGuard.js";
import type { CodeHost, RepoRef } from "../../forge/types.js";

import { assertSameMode, ownership } from "./common.js";
import type { Scope } from "./common.js";
import type { HandlerDeps } from "./deps.js";

/** Names one side effect: at most one per `(threadKey, kind, key)`, optionally bound to a head. */
export interface EffectKey {
  readonly threadKey: string;
  readonly kind: string;
  readonly key: string;
  /** The head the effect is about, so a trusted retry can clear it for that head. */
  readonly head?: string;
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
): Promise<EffectResult<T>> {
  // Fenced: the write is sent only under the ownership epoch the job started with.
  const fenced = async (): Promise<boolean> => {
    const grant = await ownership(deps, target.repo);
    return grant.allowed && grant.epoch === target.epoch;
  };
  if (!(await fenced())) return { status: "not-owned" };
  let lost = false;
  const result = await onceWhenLive(
    { host: target.host, repo: target.repo, effects: deps.effects },
    key,
    async () => {
      // Asked again after the key was reserved, immediately before the request leaves.
      if (!(await fenced())) {
        lost = true;
        throw new EffectNotSentError("the repository's ownership changed before the write");
      }
      return fn();
    },
    {
      lease: ctx.lease,
      ...(key.head === undefined ? {} : { head: key.head }),
      ...(probe === undefined ? {} : { probe }),
    },
  ).catch((error: unknown) => {
    if (lost && error instanceof EffectNotSentError) return null;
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
 * What a record stands for: `sent` counts once the repository is live,
 * `held-back` (shadow mode) and `not-sent` (writes are off) do not.
 */
export type KnownResult = "sent" | "held-back" | "not-sent";

/**
 * What is known in a job that runs in the pinned mode `writes`, after a write
 * that ended with `status` where there was one. A fact of the host's own that
 * needs no write (an approval, a verified commit) passes the mode alone: it
 * counts in the mode the job ran in. Pure.
 *
 * Invariant: only a job pinned to `live` ever answers `sent`. In shadow mode
 * "already" may mean "already held back", so it is no proof of a real write.
 */
export function knownOf(writes: WriteMode, status?: string): KnownResult {
  if (writes === "off") return "not-sent";
  return writes === "shadow" || status === "shadowed" ? "held-back" : "sent";
}

/**
 * Records a state transition that is not itself a forge write (a terminal
 * notice stands, an approval was given), the same way in shadow and live.
 *
 * Invariant: the caller says what is known ({@link knownOf}); the write mode
 * is not asked here. Unless it was `sent` the row carries `{ shadow: true }`
 * and none of `detail` that names a forge object; live rows never carry the flag.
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
  known: KnownResult,
  key: EffectKey,
  detail: JsonObject = {},
  probe?: () => Promise<EffectProbe<unknown>>,
): Promise<void> {
  // Writes that are off reach nobody either: what is recorded then never stands for a live state.
  const shadow = known !== "sent";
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
 * True when the effect or state named by `key` stands in the job's write
 * mode: a live row always, a shadow row only while nothing is sent
 * (writes in shadow mode or off).
 */
export async function isDone(
  deps: HandlerDeps,
  target: ModeTarget,
  key: EffectKey,
): Promise<boolean> {
  const row = await deps.effects.get(key.threadKey, key.kind, key.key);
  if (row === null || row.state !== "confirmed") return false;
  if (!isShadowRow(row)) return true;
  if (target.writes !== "live") return true;
  return deps.effects.has(key.threadKey, key.kind, `${key.key}${LIVE_KEY_SUFFIX}`);
}

/** What a ledger read needs to know of the job: its pinned write mode. */
type ModeTarget = Pick<Scope, "writes">;

/**
 * The ledger row that stands for `key` in the job's write mode, in any
 * state, or null: the shadow row counts only while nothing is sent, and
 * the live row is found wherever {@link liveKeyOf} put it.
 */
export async function standingRow(
  deps: HandlerDeps,
  target: ModeTarget,
  key: EffectKey,
): Promise<EffectRecord | null> {
  const row = await deps.effects.get(key.threadKey, key.kind, key.key);
  if (!isShadowRow(row) || target.writes !== "live") return row;
  return deps.effects.get(key.threadKey, key.kind, `${key.key}${LIVE_KEY_SUFFIX}`);
}

/**
 * Stores a fact about a thread (when a head was first seen) under `key`.
 *
 * Invariant: the first stored fact wins and is never moved by a later call.
 * In shadow mode the row is flagged, so a clock that ran in shadow does not
 * count against a deadline once the repository is live.
 *
 * @throws {WriteModeChangedError} when the write mode changed since the job started.
 */
export async function recordFact(
  deps: HandlerDeps,
  target: Pick<Scope, "repo" | "writes" | "modeChanged">,
  key: EffectKey,
  detail: JsonObject,
): Promise<void> {
  assertSameMode(target);
  const shadow = target.writes !== "live";
  const effectKey = shadow ? key.key : await liveKeyOf(deps, key);
  const stored = shadow ? { ...detail, [SHADOW_FLAG]: true } : detail;
  // Reserved first so the row is bound to the head: a trusted retry can clear it (`clearHead`).
  await deps.effects.reserve(key.threadKey, key.kind, effectKey, key.head);
  await deps.effects.record(key.threadKey, key.kind, effectKey, stored);
}

/**
 * Puts `detail` on an effect that `effect()` just settled with `status`, on
 * the row that `effect()` used.
 *
 * Invariant: the row keeps what it says about the write. A held-back effect
 * stays flagged, a real one never becomes flagged, whatever the mode is by now.
 */
export async function describeEffect(
  deps: HandlerDeps,
  target: ModeTarget,
  key: EffectKey,
  status: Exclude<EffectResult<unknown>["status"], "not-owned">,
  detail: JsonObject,
): Promise<void> {
  const live = status === "done" || (status === "already" && target.writes === "live");
  const effectKey = live ? await liveKeyOf(deps, key) : key.key;
  const held = isShadowRow(await deps.effects.get(key.threadKey, key.kind, effectKey));
  const stored = held ? { ...detail, [SHADOW_FLAG]: true } : detail;
  await deps.effects.confirm(key.threadKey, key.kind, effectKey, stored);
}

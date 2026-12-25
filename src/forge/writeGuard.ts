import { EffectNotSentError, TransientError } from "../core/types.js";
import type { ClassifiedError, Clock, EffectLedger, EffectStore, Logger } from "../core/types.js";
import type { JsonValue, OnceOptions, OnceResult } from "../core/types.js";
import { redact } from "../util/redact.js";
import type { CodeHost, RepoRef } from "./types.js";
import { FORGE_METHOD_ACCESS, WRITE_SPECS } from "./writeOps.js";
import type { ForgeAccess, ServiceKey, ShadowContext, WouldValue, WouldWrite } from "./writeOps.js";

/**
 * What a guarded `CodeHost` does with a write to one repository:
 * `live` sends it, `shadow` logs what it would have sent and sends nothing,
 * `off` refuses. Reads are never affected.
 */
export type WriteMode = "live" | "shadow" | "off";

/** Decides the mode for a repository. Called before every write, so a change takes effect at once. */
export type WriteDecider = (repo: RepoRef) => WriteMode;

/** One write that shadow mode held back, as logged under `effect.would`. */
export interface WouldEffect {
  /** `<service>.<method>`, for example `comments.post`. */
  readonly op: string;
  readonly forgeId: string;
  readonly repo: string;
  /** What the write was aimed at: `owner/repo#12` or the repository. */
  readonly target: string;
  /** The arguments worth knowing, with every string redacted and cut to {@link WOULD_TEXT_LIMIT}. */
  readonly detail: Readonly<Record<string, JsonValue>>;
}

/** An optional second destination for held-back writes, for comparing a shadow run with the system it replaces. */
export interface WouldEffectSink {
  would(effect: WouldEffect): void | Promise<void>;
}

/** What {@link guardWrites} needs. */
export interface WriteGuardDeps {
  readonly log: Logger;
  /** Receives every held-back write as well as the log. A failure here is logged and never becomes a write. */
  readonly effects?: WouldEffectSink;
  /** Stamps synthetic results. Defaults to the system time. */
  readonly clock?: Pick<Clock, "now">;
}

/** Longest string kept in an `effect.would` event; the rest is counted, not logged. */
export const WOULD_TEXT_LIMIT = 240;

/** Every id on a synthetic result starts with this. No forge issues such an id. */
export const SHADOW_ID_PREFIX = "shadow:";

/** True for an id made up by shadow mode. Such an id must never be stored as the id of something real. */
export function isShadowId(id: string): boolean {
  return id.startsWith(SHADOW_ID_PREFIX);
}

/**
 * Thrown when a write is attempted on a repository whose mode is `off`, on a
 * repository whose mode could not be decided, or through a method the guard
 * does not know. Fatal: retrying cannot change the answer.
 */
export class WriteRefusedError extends Error implements ClassifiedError {
  readonly retryClass = "fatal" as const;
  readonly op: string;
  readonly repo: string;
  constructor(op: string, repo: string, reason: string, options?: ErrorOptions) {
    super(`write ${op} to ${repo} refused: ${reason}`, options);
    this.name = "WriteRefusedError";
    this.op = op;
    this.repo = repo;
  }
}

const shadowedResults = new WeakSet<object>();
const deciders = new WeakMap<CodeHost, WriteDecider>();

/**
 * True for an object a guarded write returned without sending anything. A
 * caller must not record such a result as an effect that happened. Writes
 * that return nothing or a plain string cannot carry the mark; ask
 * {@link writeModeOf} before the write, or use {@link onceWhenLive}.
 */
export function isShadowed(result: unknown): boolean {
  return typeof result === "object" && result !== null && shadowedResults.has(result);
}

/**
 * The mode a host applies to writes for `repo`. A host that was not wrapped
 * by {@link guardWrites} answers `off`, and so does a decider that throws:
 * code that asks before acting therefore refuses to act through an unguarded
 * host. Anything that changes the forge without going through a `CodeHost`
 * method (a `git push` above all) calls this first and proceeds only on `live`.
 */
export function writeModeOf(host: CodeHost, repo: RepoRef): WriteMode {
  const decide = deciders.get(host);
  if (decide === undefined) return "off";
  try {
    return decide(repo);
  } catch {
    return "off";
  }
}

/** {@link OnceResult}, or the statement that the effect was held back by shadow mode. */
export type GuardedOnceResult<T> = OnceResult<T> | { readonly ran: false; readonly shadowed: true };

/** The field on an effect row that was recorded in shadow mode: no write was sent for it. */
export const SHADOW_EFFECT_FLAG = "shadow";

/** Appended to an effect key when the plain key holds a shadow row, so the live effect runs once for real. */
export const LIVE_KEY_SUFFIX = ":live";

type LedgerSteps = Pick<EffectLedger, "get" | "reserve" | "confirm" | "release">;

/** The effect store, with the step-by-step ledger methods when the implementation has them. */
type Effects = EffectStore & Partial<LedgerSteps>;

/** The ledger methods the shadow rule needs, or null for a store that offers only `once`/`has`/`record`. */
function ledgerOf(effects: Effects): LedgerSteps | null {
  const { get, reserve, confirm, release } = effects;
  if (get === undefined || reserve === undefined) return null;
  if (confirm === undefined || release === undefined) return null;
  return {
    get: (...args) => get.apply(effects, args),
    reserve: (...args) => reserve.apply(effects, args),
    confirm: (...args) => confirm.apply(effects, args),
    release: (...args) => release.apply(effects, args),
  };
}

/**
 * `EffectStore.once` for a write through a guarded host, and the ONE rule
 * for what shadow mode does to the effect ledger: shadow makes the same
 * state transition as live and withholds only the outward write.
 *
 * - `live`: `effects.once`. When the key holds a row that was recorded in
 *   shadow, the effect runs under `<key>:live` instead, so a shadow row never
 *   stands for a real write and the write happens exactly once after the
 *   repository goes live.
 * - `shadow`: `effects.once` too (the guard holds the forge writes of `fn`
 *   back and logs them), but the effect is recorded as confirmed with
 *   `{ shadow: true }` and the caller's `head`, and nothing else: no forge id,
 *   no result. A repeat in shadow answers `confirmed`, as it would live.
 * - `off`: {@link WriteRefusedError}; `fn` does not run.
 *
 * The mode may change at any moment. A shadow row is written only when it is
 * known that nothing was sent: a marked stand-in came back, or the mode was
 * `shadow` both before and after `fn`. When the mode changed while `fn` ran
 * and the result carries no mark, the outcome is unknown: the effect stays
 * `attempted` and a {@link TransientError} asks for a retry. An `attempted`
 * effect is settled in either mode by `options.probe` (a read of the forge)
 * and, without a probe, is answered as `attempted` and left alone. So a flip
 * in the middle of a write neither loses it nor sends it twice.
 *
 * Telling a shadow row from a real one needs the ledger's `get`. With a
 * store that has only `once`/`has`/`record`, shadow records NOTHING: a row
 * that could not be recognised later would suppress the real write.
 */
export async function onceWhenLive<T>(
  target: { readonly host: CodeHost; readonly repo: RepoRef; readonly effects: Effects },
  effect: { readonly threadKey: string; readonly kind: string; readonly key: string },
  fn: () => Promise<T>,
  options?: OnceOptions<T>,
): Promise<GuardedOnceResult<T>> {
  const { threadKey, kind, key } = effect;
  const modeNow = (): WriteMode => writeModeOf(target.host, target.repo);
  const mode = modeNow();
  if (mode === "off") throw new WriteRefusedError(kind, target.repo.slug, "writes are off");
  const ledger = ledgerOf(target.effects);
  const row = mode === "live" && ledger !== null ? await ledger.get(threadKey, kind, key) : null;
  const shadowRow = row?.detail?.[SHADOW_EFFECT_FLAG] === true;
  const usedKey = shadowRow ? `${key}${LIVE_KEY_SUFFIX}` : key;

  let heldBack = false;
  const send = async (): Promise<T> => {
    const before = modeNow();
    const inShadow = (): boolean => before === "shadow" && modeNow() === "shadow";
    let value: T;
    try {
      value = await fn();
    } catch (error) {
      // Nothing can have been sent, so the failed attempt does not have to be settled.
      if (inShadow()) await ledger?.release(threadKey, kind, usedKey, true);
      throw error;
    }
    if (isShadowed(value) || inShadow()) {
      heldBack = true;
      throw new EffectNotSentError("the write was held back by shadow mode");
    }
    if (before !== "live" || modeNow() !== "live") {
      throw new TransientError(`the write mode changed during ${kind}; settling later`);
    }
    return value;
  };
  try {
    return await target.effects.once(threadKey, kind, usedKey, send, options);
  } catch (error) {
    if (!heldBack || !(error instanceof EffectNotSentError)) throw error;
  }
  if (ledger !== null) {
    const taken = await ledger.reserve(threadKey, kind, key, options?.head);
    // Another worker attempted it for real in the meantime: not ours to overwrite.
    if (!taken.reserved && taken.existing.state === "attempted") {
      return { ran: false, state: "attempted" };
    }
    if (taken.reserved || taken.existing.state !== "confirmed") {
      await ledger.confirm(threadKey, kind, key, { [SHADOW_EFFECT_FLAG]: true });
    }
  }
  return { ran: false, shadowed: true };
}

function wouldValue(value: Exclude<WouldValue, undefined>): JsonValue {
  if (typeof value !== "string") return typeof value === "object" ? value.map(cut) : value;
  return cut(value);
}

/** Redacts first and cuts second: cutting first could leave half a secret that no pattern matches. */
function cut(text: string): string {
  const safe = redact(text);
  if (safe.length <= WOULD_TEXT_LIMIT) return safe;
  const rest = safe.length - WOULD_TEXT_LIMIT;
  return `${safe.slice(0, WOULD_TEXT_LIMIT)}... (+${String(rest)} chars)`;
}

function describe(op: string, forgeId: string, would: WouldWrite<unknown>): WouldEffect {
  const detail: Record<string, JsonValue> = {};
  for (const [name, value] of Object.entries(would.detail)) {
    if (value !== undefined) detail[name] = wouldValue(value);
  }
  return { op, forgeId, repo: would.repo.slug, target: cut(would.target), detail };
}

type Method = (...args: readonly unknown[]) => unknown;
type Spec = (...args: readonly unknown[]) => WouldWrite<unknown> & {
  readonly shadow?: (context: ShadowContext) => unknown;
};

interface GuardState {
  readonly forgeId: string;
  readonly decide: WriteDecider;
  readonly deps: WriteGuardDeps;
  readonly context: ShadowContext;
}

function guardedWrite(op: string, send: Method, spec: Spec, state: GuardState): Method {
  return async (...args) => {
    const would = spec(...args);
    let mode: WriteMode;
    try {
      mode = state.decide(would.repo);
    } catch (cause) {
      state.deps.log.event("effect.refused", { op, repo: would.repo.slug, reason: "undecided" });
      throw new WriteRefusedError(op, would.repo.slug, "the mode could not be decided", { cause });
    }
    if (mode === "live") return send(...args);
    if (mode !== "shadow") {
      state.deps.log.event("effect.refused", { op, repo: would.repo.slug, reason: "off" });
      throw new WriteRefusedError(op, would.repo.slug, "writes are off for this repository");
    }
    const effect = describe(op, state.forgeId, would);
    state.deps.log.event("effect.would", { ...effect });
    try {
      await state.deps.effects?.would(effect);
    } catch {
      state.deps.log.event("effect.would_unrecorded", { op, repo: effect.repo });
    }
    const result = would.shadow?.(state.context);
    if (typeof result === "object" && result !== null) shadowedResults.add(result);
    return result;
  };
}

function guardedService(name: ServiceKey, service: object, state: GuardState): object {
  const access: Readonly<Record<string, ForgeAccess>> = FORGE_METHOD_ACCESS[name];
  const specs: Readonly<Record<string, unknown>> = WRITE_SPECS[name];
  const guarded: Record<string, Method> = {};
  for (const [method, kind] of Object.entries(access)) {
    const member: unknown = Reflect.get(service, method);
    // An optional member the adapter does not offer stays absent, so capability probing still works.
    if (typeof member !== "function") continue;
    const send = (...args: readonly unknown[]): unknown => Reflect.apply(member, service, args);
    guarded[method] =
      kind === "read"
        ? send
        : guardedWrite(`${name}.${method}`, send, specs[method] as Spec, state);
  }
  return guarded;
}

/**
 * Wraps a `CodeHost` so that every write goes through one decision. This is
 * the single chokepoint for shadow mode and for repositories that are off:
 * composition wraps every `CodeHost` it builds, and nothing else holds the
 * unwrapped one.
 *
 * - `live`: the write is passed through unchanged.
 * - `shadow`: nothing is sent. The guard logs `effect.would` (operation,
 *   target, redacted and size-capped arguments) and returns a stand-in: nothing
 *   for a write that returns nothing, otherwise a synthetic value whose ids
 *   satisfy {@link isShadowId} and which {@link isShadowed} recognises.
 * - `off`, or a decider that throws: {@link WriteRefusedError}.
 *
 * Reads always pass through. Only the methods listed in
 * `FORGE_METHOD_ACCESS` exist on the result, so an adapter's extra method
 * cannot be reached around the guard, and that list is checked by the
 * compiler against the forge contract.
 */
export function guardWrites(host: CodeHost, decide: WriteDecider, deps: WriteGuardDeps): CodeHost {
  let issued = 0;
  const now = deps.clock ?? { now: () => new Date() };
  const context: ShadowContext = {
    id: () => `${SHADOW_ID_PREFIX}${String((issued += 1))}`,
    now: () => now.now().toISOString(),
  };
  const state: GuardState = { forgeId: host.forgeId, decide, deps, context };
  const services: Record<string, object> = {};
  for (const name of Object.keys(FORGE_METHOD_ACCESS) as ServiceKey[]) {
    const service = host[name];
    if (service !== undefined) services[name] = guardedService(name, service, state);
  }
  const guarded = {
    kind: host.kind,
    forgeId: host.forgeId,
    instance: host.instance,
    capabilities: host.capabilities,
    ...services,
  } as unknown as CodeHost;
  deciders.set(guarded, decide);
  return guarded;
}

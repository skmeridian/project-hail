import { EffectNotSentError, TransientError } from "../core/types.js";
import type {
  ClassifiedError,
  Clock,
  EffectLedger,
  EffectRecord,
  EffectStore,
  Logger,
} from "../core/types.js";
import type { JsonValue, OnceOptions, OnceResult } from "../core/types.js";
import { redact } from "../util/redact.js";
import { assertMaySend } from "../util/sendCheck.js";
import { prRefFromThreadKey } from "./types.js";
import type { CodeHost, PrRef, RepoRef } from "./types.js";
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
  /**
   * The mode the newest process of this instance recorded for a repository,
   * read afresh. Asked before every write that would really be sent: anything
   * but `live`, and any failure to read it, refuses the write. It can only
   * make the guard stricter. Absent: the decider alone decides.
   */
  readonly recorded?: (repo: RepoRef) => Promise<WriteMode>;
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

/**
 * Thrown by a host pinned with {@link pinWriteMode} when the repository's
 * mode is no longer the pinned one, and by any guarded host when a write
 * would be sent but the recorded mode ({@link WriteGuardDeps.recorded}) is
 * stricter or unreadable. Transient: the job runs again and starts in the
 * mode that holds then. The write that met it was not sent; an earlier one of
 * the same job may have been.
 */
export class WriteModeChangedError extends TransientError {
  constructor(
    repo: string,
    what = `the write mode of ${repo} changed while the job ran`,
    options?: ErrorOptions,
  ) {
    super(what, options);
    this.name = "WriteModeChangedError";
  }
}

const shadowedResults = new WeakSet<object>();
/** Push credentials the guard issued in `live`, with the repository each was issued for. */
const issuedPushCredentials = new WeakMap<object, string>();
const PUSH_CREDENTIALS_OP = "identity.pushCredentials";

const repoKey = (repo: RepoRef): string => `${repo.forgeId}\n${repo.slug.toLowerCase()}`;

/**
 * True only for the very object a guarded host's `identity.pushCredentials`
 * returned in `live` mode for this repository. Nothing outside this module
 * can make it true: a copy of an issued credential, a hand-made object with
 * the right fields, a fetch credential, shadow mode's stand-in and a
 * credential issued for another repository are all false. `git push`
 * requires it, so a push cannot be given a token the guard did not release.
 */
export function isIssuedPushCredential(credentials: unknown, repo: RepoRef): boolean {
  return (
    typeof credentials === "object" &&
    credentials !== null &&
    issuedPushCredentials.get(credentials) === repoKey(repo)
  );
}
const guards = new WeakMap<CodeHost, GuardState>();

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
 * method (a `git push` above all) sends through {@link sendWhenLive}, which
 * asks this immediately before sending.
 */
export function writeModeOf(host: CodeHost, repo: RepoRef): WriteMode {
  const state = guards.get(host);
  if (state === undefined) return "off";
  try {
    return state.decide(repo);
  } catch (error) {
    if (error instanceof WriteModeChangedError) throw error;
    return "off";
  }
}

/** The mode that holds at this moment, also behind a pinned host. Never throws. */
function modeNowOf(host: CodeHost, repo: RepoRef): WriteMode {
  const state = guards.get(host);
  if (state === undefined) return "off";
  try {
    return (state.unpinned ?? state.decide)(repo);
  } catch {
    return "off";
  }
}

const STRICTNESS: Readonly<Record<WriteMode, number>> = { live: 0, shadow: 1, off: 2 };

/** The stricter of two modes. Pure. */
export function stricterMode(a: WriteMode, b: WriteMode): WriteMode {
  return STRICTNESS[a] >= STRICTNESS[b] ? a : b;
}

/**
 * The mode the newest process recorded ({@link WriteGuardDeps.recorded});
 * `live`, which restricts nothing, for a host that has no record to ask.
 *
 * @throws {WriteModeChangedError} transient, when the record cannot be read: no mode may be assumed.
 */
async function recordedOf(host: CodeHost, repo: RepoRef): Promise<WriteMode> {
  try {
    return (await guards.get(host)?.deps.recorded?.(repo)) ?? "live";
  } catch (cause) {
    const what = `the recorded write mode of ${repo.slug} could not be read`;
    throw new WriteModeChangedError(repo.slug, what, { cause });
  }
}

/**
 * The mode that holds for `repo` across this instance: the stricter of the
 * host's own mode, loaded when the process started, and the recorded one. The
 * record is read only when the host itself is live; nothing is sent otherwise.
 *
 * @throws {WriteModeChangedError} transient, when the record cannot be read.
 */
export async function writeModeNow(host: CodeHost, repo: RepoRef): Promise<WriteMode> {
  const own = modeNowOf(host, repo);
  return own === "live" ? stricterMode(own, await recordedOf(host, repo)) : own;
}

/** A host with the write mode of one repository fixed for the length of a job. */
export interface PinnedWrites {
  /**
   * The same host. {@link writeModeOf} answers the pinned mode for it; once
   * the real mode differs, that question and every write to the repository
   * throw {@link WriteModeChangedError} and nothing is sent.
   */
  readonly host: CodeHost;
  readonly mode: WriteMode;
  /** True when the repository's mode is not the pinned one at this moment. */
  readonly changed: () => boolean;
}

/**
 * Reads the host's own mode of `repo` once and pins it, or pins `recorded`
 * when that is stricter.
 *
 * Invariant: whoever holds the result acts in one mode only. What was
 * decided or recorded as held back can never be followed by a write that is
 * really sent, nor the other way round. Any later change of the host's own
 * mode ends it, in either direction. Reads are not affected, and neither
 * are other repositories. A host that is not guarded stays unguarded and
 * answers `off`.
 */
export function pinWriteMode(
  host: CodeHost,
  repo: RepoRef,
  recorded: WriteMode = "live",
): PinnedWrites {
  const own = writeModeOf(host, repo);
  const mode = stricterMode(own, recorded);
  const changed = (): boolean => modeNowOf(host, repo) !== own;
  const state = guards.get(host);
  if (state === undefined) return { host, mode, changed };
  const pinnedRepo = repoKey(repo);
  const decide: WriteDecider = (other) => {
    if (repoKey(other) !== pinnedRepo) return state.decide(other);
    if (changed()) throw new WriteModeChangedError(repo.slug);
    return mode;
  };
  const base = state.unpinned ?? state.decide;
  const unpinned: WriteDecider = (other) =>
    repoKey(other) === pinnedRepo ? stricterMode(base(other), recorded) : base(other);
  const pinned = wrap(state.raw, { ...state, decide, unpinned, sent: { count: 0 } });
  return { host: pinned, mode, changed };
}

/**
 * {@link pinWriteMode} for a job that starts now: in the stricter of the
 * host's own mode and the one the newest process recorded. A job that starts
 * after the repository became stricter therefore runs in that mode from its
 * first step, and what it holds back is logged and recorded as in any shadow
 * run.
 *
 * @throws {WriteModeChangedError} transient, when the record cannot be read.
 */
export async function pinWriteModeNow(host: CodeHost, repo: RepoRef): Promise<PinnedWrites> {
  const own = pinWriteMode(host, repo);
  if (own.mode === "off") return own;
  let recorded: WriteMode;
  try {
    recorded = await recordedOf(host, repo);
  } catch (error) {
    // Shadow sends nothing that this record could forbid, except the removal that asks for it itself.
    if (own.mode === "shadow") return own;
    throw error;
  }
  const same = stricterMode(own.mode, recorded) === own.mode;
  return same ? own : pinWriteMode(host, repo, recorded);
}

/**
 * True for a host that {@link guardWrites} produced. Code that hands a
 * host's writes on as plain functions (a reviewer's summon actions) checks
 * this first, so a closure over an unguarded host is never built.
 */
export function isGuarded(host: CodeHost): boolean {
  return guards.has(host);
}

/** A write that does not go through a `CodeHost` method, described for the log. */
export interface OutboundWrite {
  /** A dotted name outside the forge contract's services, for example `git.push`. */
  readonly op: string;
  /** What the write is aimed at, for example `octo-org/widgets@feature/x`. */
  readonly target: string;
  readonly detail: Readonly<Record<string, WouldValue>>;
}

/** What {@link sendWhenLive} did: the value `send` returned, or the statement that nothing was sent. */
export type SendResult<T> =
  { readonly sent: true; readonly value: T } | { readonly sent: false; readonly shadowed: true };

/**
 * The chokepoint for a write that is not a `CodeHost` method: `git push` and
 * anything like it. The mode is decided here, immediately before `send`, by
 * the same decider and the same recorded mode that guard the host's own writes.
 *
 * - `live`: `send` runs and its value is returned.
 *   The job's lease is checked first (`assertMaySend`): a job that was taken
 *   back sends nothing.
 * - `shadow`: `send` does not run; `effect.would` is logged (and passed to the
 *   sink) exactly as for a guarded forge write.
 * - `off`, an undecidable mode, or a host that was never wrapped by
 *   {@link guardWrites}: {@link WriteRefusedError}; `send` does not run.
 */
export async function sendWhenLive<T>(
  host: CodeHost,
  repo: RepoRef,
  write: OutboundWrite,
  send: () => Promise<T>,
): Promise<SendResult<T>> {
  const state = guards.get(host);
  // An unguarded host has no state; assertWritable refuses it.
  if (state === undefined) {
    assertWritable(host, repo, write.op);
  } else if ((await decideToSend(write.op, repo, state)) === "live") {
    state.sent.count += 1;
    return { sent: true, value: await send() };
  } else {
    await holdBack(write.op, { repo, target: write.target, detail: write.detail }, state);
  }
  return { sent: false, shadowed: true };
}

/**
 * Answers `live` or `shadow` for a write named `op`, and throws
 * {@link WriteRefusedError} (logged as `effect.refused`) when writes are off,
 * the mode cannot be decided, or the host was never wrapped by
 * {@link guardWrites}. For work that is pointless when the write at its end
 * will be refused; the write itself still goes through {@link sendWhenLive}.
 */
export function assertWritable(host: CodeHost, repo: RepoRef, op: string): "live" | "shadow" {
  const state = guards.get(host);
  if (state === undefined) {
    throw new WriteRefusedError(op, repo.slug, "the host is not write-guarded");
  }
  return decideOrRefuse(op, repo, state);
}

/**
 * Why an entry that Hail made must leave the merge queue although Hail may not write otherwise.
 * `unreadable`: consent or the kill switch could not be read, which counts as a stop.
 * `lifted`: the stop is over, and the removal that had begun is carried through.
 */
export type QueueStop = "no-consent" | "shadow" | "kill-switch" | "unreadable" | "lifted";

/** True for the ledger row of a merge that Hail really requested through the queue, for this pull request. */
function requestedInQueue(made: EffectRecord, pr: PrRef): boolean {
  const { detail } = made;
  if (made.state !== "confirmed" || detail?.[SHADOW_EFFECT_FLAG] === true) return false;
  const of = prRefFromThreadKey(made.threadKey, pr.repo.forgeId);
  const same = of?.number === pr.number && repoKey(of.repo) === repoKey(pr.repo);
  return same && detail?.["mode"] === "queue" && detail["state"] === "requested";
}

/**
 * The single exception to the write mode (ADR 0010): takes a pull request
 * out of the merge queue after the permission to merge ended, in shadow mode
 * too. It can do nothing else: the operation is fixed, and `made` must be the
 * ledger row that says Hail itself put this pull request into the queue.
 *
 * Invariants: a repository whose writes are off, a mode that cannot be
 * decided, an unguarded host and any other row are refused with
 * {@link WriteRefusedError}. So is, with {@link WriteModeChangedError}, a
 * repository a newer process recorded as `off`: this instance gave it up, and
 * the job starts over in that mode. Each use is logged as
 * `effect.after_stop`. The caller checks ownership, and that the entry in the
 * queue is Hail's.
 */
export async function leaveQueueAfterStop(
  host: CodeHost,
  pr: PrRef,
  made: EffectRecord,
  stop: QueueStop,
): Promise<void> {
  const op = "mergeQueue.dequeue";
  const mode = assertWritable(host, pr.repo, op);
  const leave = guards.get(host)?.leaveQueue;
  if (leave === undefined || !requestedInQueue(made, pr)) {
    guards
      .get(host)
      ?.deps.log.event("effect.refused", { op, repo: pr.repo.slug, reason: "origin" });
    throw new WriteRefusedError(op, pr.repo.slug, "the queue entry is not on record as Hail's");
  }
  if ((await recordedOf(host, pr.repo)) === "off") {
    const what = `write ${op} to ${pr.repo.slug} refused: a newer process turned writes off`;
    const event = { op, repo: pr.repo.slug, reason: "recorded-mode-stricter" };
    guards.get(host)?.deps.log.event("effect.refused", event);
    throw new WriteModeChangedError(pr.repo.slug, what);
  }
  const fields = { op, repo: pr.repo.slug, pr: pr.number, stop, mode };
  guards.get(host)?.deps.log.event("effect.after_stop", fields);
  await leave(pr);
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
 * in the middle of a write neither loses it nor sends it twice. On a host
 * pinned with {@link pinWriteMode} a changed mode ends in
 * {@link WriteModeChangedError}; the effect is released only when none of the
 * writes of `fn` had been sent before.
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
  const modeNow = (): WriteMode => modeNowOf(target.host, target.repo);
  const mode = writeModeOf(target.host, target.repo);
  if (mode === "off") throw new WriteRefusedError(kind, target.repo.slug, "writes are off");
  const ledger = ledgerOf(target.effects);
  const row = mode === "live" && ledger !== null ? await ledger.get(threadKey, kind, key) : null;
  const shadowRow = row?.detail?.[SHADOW_EFFECT_FLAG] === true;
  const usedKey = shadowRow ? `${key}${LIVE_KEY_SUFFIX}` : key;

  let heldBack = false;
  const pinned = guards.get(target.host)?.unpinned !== undefined;
  const sentSoFar = (): number => guards.get(target.host)?.sent.count ?? 0;
  const send = async (): Promise<T> => {
    const before = modeNow();
    const sentBefore = sentSoFar();
    // A host pinned to shadow refuses to send whatever the mode is by now, so nothing can have left.
    const inShadow = (): boolean =>
      pinned ? mode === "shadow" : before === "shadow" && modeNow() === "shadow";
    let value: T;
    try {
      value = await fn();
    } catch (error) {
      // Nothing can have been sent, so the failed attempt does not have to be settled.
      if (inShadow()) await ledger?.release(threadKey, kind, usedKey, true);
      if (error instanceof WriteModeChangedError && sentSoFar() === sentBefore) {
        throw new EffectNotSentError(error.message, { cause: error });
      }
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
    if (!(error instanceof EffectNotSentError)) throw error;
    if (error.cause instanceof WriteModeChangedError) throw error.cause;
    if (!heldBack) throw error;
  }
  if (ledger !== null) {
    const taken = await ledger.reserve(threadKey, kind, key, options?.head);
    if (taken.reserved) {
      await ledger.confirm(threadKey, kind, key, { [SHADOW_EFFECT_FLAG]: true });
    } else if (taken.existing.state !== "confirmed") {
      // Another worker took the key in the meantime, perhaps to write for real: not ours to overwrite.
      return { ran: false, state: taken.existing.state };
    }
  }
  // The row is flagged; the job must not go on in a mode that no longer holds.
  if (pinned && modeNow() !== mode) throw new WriteModeChangedError(target.repo.slug);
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

function describe(
  op: string,
  forgeId: string,
  would: Pick<WouldWrite<unknown>, "repo" | "target" | "detail">,
): WouldEffect {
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
  /** The unguarded removal from the merge queue, for {@link leaveQueueAfterStop} alone. */
  readonly leaveQueue: ((pr: PrRef) => Promise<void>) | undefined;
  readonly forgeId: string;
  /** The host the guard wraps. */
  readonly raw: CodeHost;
  readonly decide: WriteDecider;
  /** The decider behind a pinned one. Absent on a host that is not pinned. */
  readonly unpinned?: WriteDecider;
  readonly deps: WriteGuardDeps;
  readonly context: ShadowContext;
  /** How many writes were passed on to be sent. */
  readonly sent: { count: number };
}

/** `live` or `shadow`; anything else is logged as `effect.refused` and thrown. */
function decideOrRefuse(op: string, repo: RepoRef, state: GuardState): "live" | "shadow" {
  let mode: WriteMode;
  try {
    mode = state.decide(repo);
  } catch (cause) {
    if (cause instanceof WriteModeChangedError) {
      state.deps.log.event("effect.refused", { op, repo: repo.slug, reason: "mode-changed" });
      throw cause;
    }
    state.deps.log.event("effect.refused", { op, repo: repo.slug, reason: "undecided" });
    throw new WriteRefusedError(op, repo.slug, "the mode could not be decided", { cause });
  }
  if (mode === "live" || mode === "shadow") return mode;
  state.deps.log.event("effect.refused", { op, repo: repo.slug, reason: "off" });
  throw new WriteRefusedError(op, repo.slug, "writes are off for this repository");
}

/**
 * The mode a write goes out in. `live` is answered only when the recorded mode
 * is `live` too and the job's lease was read and is still held. The decider is
 * asked again after these reads, which take a moment, so it answers
 * immediately before the write is sent. A mode that is `shadow` first stays so
 * for this write: it can never go out without these reads.
 */
async function decideToSend(
  op: string,
  repo: RepoRef,
  state: GuardState,
): Promise<"live" | "shadow"> {
  if (decideOrRefuse(op, repo, state) === "shadow") return "shadow";
  await assertRecordedLive(op, repo, state);
  await assertMaySend();
  return decideOrRefuse(op, repo, state);
}

/** Refuses `op` unless the recorded mode is `live`, or this host has no record to ask. */
async function assertRecordedLive(op: string, repo: RepoRef, state: GuardState): Promise<void> {
  const { recorded } = state.deps;
  if (recorded === undefined) return;
  const refuse = (reason: string, what: string, cause?: unknown): never => {
    state.deps.log.event("effect.refused", { op, repo: repo.slug, reason });
    throw new WriteModeChangedError(repo.slug, `write ${op} to ${repo.slug} refused: ${what}`, {
      cause,
    });
  };
  let newest: WriteMode;
  try {
    newest = await recorded(repo);
  } catch (error) {
    return refuse("recorded-mode-unreadable", "the recorded write mode could not be read", error);
  }
  if (newest !== "live") {
    refuse("recorded-mode-stricter", "a newer process recorded a stricter write mode");
  }
}

/** Logs a write that shadow mode did not send, and tells the sink. */
async function holdBack(
  op: string,
  would: Pick<WouldWrite<unknown>, "repo" | "target" | "detail">,
  state: GuardState,
): Promise<void> {
  const effect = describe(op, state.forgeId, would);
  state.deps.log.event("effect.would", { ...effect });
  try {
    await state.deps.effects?.would(effect);
  } catch {
    state.deps.log.event("effect.would_unrecorded", { op, repo: effect.repo });
  }
}

function guardedWrite(op: string, send: Method, spec: Spec, state: GuardState): Method {
  return async (...args) => {
    const would = spec(...args);
    if ((await decideToSend(op, would.repo, state)) === "live") {
      state.sent.count += 1;
      const sent: unknown = await send(...args);
      if (op === PUSH_CREDENTIALS_OP && typeof sent === "object" && sent !== null) {
        // Frozen, so the issued object cannot be given another secret afterwards.
        issuedPushCredentials.set(Object.freeze(sent), repoKey(would.repo));
      }
      return sent;
    }
    await holdBack(op, would, state);
    const result = would.shadow?.(state.context);
    if (typeof result === "object" && result !== null) shadowedResults.add(result);
    return result;
  };
}

/**
 * `identity.gitCredentials` is a read, but on most forges the token it
 * returns could push. Outside `live` the guard therefore hands it on only
 * when the adapter marked it `access: "read"`; otherwise it answers null (no
 * credential: fetch anonymously) and logs `credential.withheld`. So no code
 * that goes through the guarded host is handed a token that could push for a
 * repository in shadow or off. The token can still exist inside the process:
 * the adapter holds the forge credentials and mints one when asked; the
 * guard only never hands it out.
 */
function guardedFetchCredentials(send: Method, state: GuardState): Method {
  return async (...args) => {
    const repo = args[0] as RepoRef;
    let mode: WriteMode;
    try {
      mode = state.decide(repo);
    } catch {
      mode = "off";
    }
    // The adapter is asked in every mode: only its answer says whether the token is read-only.
    const credentials = (await send(...args)) as { readonly access?: unknown } | null;
    if (credentials === null || mode === "live" || credentials.access === "read") {
      return credentials;
    }
    state.deps.log.event("credential.withheld", { op: "identity.gitCredentials", repo: repo.slug });
    return null;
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
    const op = `${name}.${method}`;
    if (op === "identity.gitCredentials") guarded[method] = guardedFetchCredentials(send, state);
    else if (kind === "read") guarded[method] = send;
    else guarded[method] = guardedWrite(op, send, specs[method] as Spec, state);
  }
  return guarded;
}

/**
 * Wraps a `CodeHost` so that every write goes through one decision. This is
 * the single chokepoint for shadow mode and for repositories that are off:
 * composition wraps every `CodeHost` it builds, and nothing else holds the
 * unwrapped one.
 *
 * - `live`: the write is passed through unchanged, unless the recorded mode
 *   ({@link WriteGuardDeps.recorded}) is stricter or unreadable.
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
  const queue = host.mergeQueue;
  const leaveQueue = queue === undefined ? undefined : (pr: PrRef) => queue.dequeue(pr);
  const { forgeId } = host;
  const sent = { count: 0 };
  return wrap(host, { forgeId, raw: host, decide, deps, context, sent, leaveQueue });
}

/** Builds the guarded host of one state. */
function wrap(host: CodeHost, state: GuardState): CodeHost {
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
  guards.set(guarded, state);
  return guarded;
}

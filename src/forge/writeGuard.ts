import { EffectNotSentError, TransientError } from "../core/types.js";
import type {
  ClassifiedError,
  Clock,
  EffectLedger,
  EffectRecord,
  EffectStore,
  Lease,
  Logger,
} from "../core/types.js";
import type { JsonValue, OnceOptions, OnceResult } from "../core/types.js";
import { redact } from "../util/redact.js";
import { assertMayLeave, assertMaySend, withFurtherSendCheck } from "../util/sendCheck.js";
import { storable } from "../util/storable.js";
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
  } catch {
    return "off";
  }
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
 * the same decider that guards the host's own writes.
 *
 * - `live`: `send` runs and its value is returned.
 *   The job's checks are asked first, and once more with the mode directly
 *   before `send` (`assertMayLeave`): a job that was taken back sends nothing,
 *   and from then on the write counts as one that left.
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
  const decide = (): "live" | "shadow" => assertWritable(host, repo, write.op);
  if ((await modeToSendIn(decide)) === "live") {
    const result = await whileAllowed(decide, (mode) => mode === "live").send(async () => {
      await assertMayLeave();
      return send();
    });
    if (result.sent) return result;
    // Not live any more. Off, or not to be decided, is thrown here.
    decide();
  }
  const state = guards.get(host);
  if (state !== undefined) {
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
 * {@link WriteRefusedError}. Each use is logged as `effect.after_stop`. The
 * job's lease is read directly before the request, in shadow mode too, and
 * its error is thrown (`assertMaySend`): nothing was sent then. The
 * caller checks ownership, and that the entry in the queue is Hail's.
 */
export async function leaveQueueAfterStop(
  host: CodeHost,
  pr: PrRef,
  made: EffectRecord,
  stop: QueueStop,
): Promise<void> {
  const op = "mergeQueue.dequeue";
  assertWritable(host, pr.repo, op);
  const leave = guards.get(host)?.leaveQueue;
  if (leave === undefined || !requestedInQueue(made, pr)) {
    guards
      .get(host)
      ?.deps.log.event("effect.refused", { op, repo: pr.repo.slug, reason: "origin" });
    throw new WriteRefusedError(op, pr.repo.slug, "the queue entry is not on record as Hail's");
  }
  await assertMaySend();
  // Asked again after that read, which takes a moment: a repository that is off by now gets no write.
  const mode = assertWritable(host, pr.repo, op);
  const fields = { op, repo: pr.repo.slug, pr: pr.number, stop, mode };
  guards.get(host)?.deps.log.event("effect.after_stop", fields);
  // A request may wait behind others: the same is asked once more right before it leaves.
  const allowed = whileAllowed(() => assertWritable(host, pr.repo, op));
  if ((await allowed.send(() => leave(pr))).sent) return;
  assertWritable(host, pr.repo, op);
  throw new TransientError(`the write mode changed during ${op}`);
}

/** {@link OnceResult}, or the statement that the effect was held back by shadow mode. */
export type GuardedOnceResult<T> = OnceResult<T> | { readonly ran: false; readonly shadowed: true };

/** The field on an effect row that was recorded in shadow mode: no write was sent for it. */
export const SHADOW_EFFECT_FLAG = "shadow";

/** The field of a shadow row that holds the text that was not sent, for a person. No decision reads it. */
export const SHADOW_EFFECT_TEXT = "text";

/** {@link SHADOW_EFFECT_TEXT} for a row: without secrets, and with no character Postgres refuses. */
export function shadowText(text: string): { readonly [SHADOW_EFFECT_TEXT]: string } {
  return { [SHADOW_EFFECT_TEXT]: storable(redact(text)) };
}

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
 * Takes back an attempt that ended before anything left the host,
 * while `lease` still holds. Never throws: when it cannot be done the row
 * stays `attempted`, which is settled by reading.
 */
export async function releaseUnsent(
  ledger: Pick<EffectLedger, "release">,
  {
    threadKey,
    kind,
    key,
  }: { readonly threadKey: string; readonly kind: string; readonly key: string },
  lease: Lease,
): Promise<void> {
  await ledger.release(threadKey, kind, key, true, lease).catch(() => false);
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
 *   `{ shadow: true }`, the caller's `head` and, for a write that is a text,
 *   that whole text ({@link SHADOW_EFFECT_TEXT}), so that a person can judge
 *   its wording. Nothing else: no forge id, no result. A repeat in shadow answers `confirmed`, as it would live.
 * - `off`: {@link WriteRefusedError}; `fn` does not run.
 *
 * The mode may change at any moment. A shadow row is written only when it is
 * known that nothing was sent: a marked stand-in came back, or the mode was
 * `shadow` both before and after `fn`. When the mode changed while `fn` ran
 * and the result carries no mark, the outcome is unknown: the effect stays
 * `attempted` and a {@link TransientError} asks for a retry. An `attempted`
 * effect is settled in either mode by `options.probe` (a read of the forge)
 * and, without a probe, is answered as `attempted` and left alone. That
 * includes one under `<key>:live`, whose plain key holds a shadow row. So a
 * flip in the middle of a write neither loses it nor sends it twice.
 *
 * When anything stopped the write before its first request left (a check, a
 * read, a missing credential), the attempt is taken back under
 * `options.lease`: nothing was sent, so nothing has to be settled. Is the lease gone, the row stays
 * `attempted` for the next holder to settle.
 *
 * Telling a shadow row from a real one needs the ledger's `get`. With a
 * store that has only `once`/`has`/`record`, shadow records NOTHING: a row
 * that could not be recognised later would suppress the real write.
 */
export async function onceWhenLive<T>(
  target: { readonly host: CodeHost; readonly repo: RepoRef; readonly effects: Effects },
  effect: {
    readonly threadKey: string;
    readonly kind: string;
    readonly key: string;
    readonly text?: string;
  },
  fn: () => Promise<T>,
  options?: OnceOptions<T>,
): Promise<GuardedOnceResult<T>> {
  const { threadKey, kind, key } = effect;
  const modeNow = (): WriteMode => writeModeOf(target.host, target.repo);
  const mode = modeNow();
  if (mode === "off") throw new WriteRefusedError(kind, target.repo.slug, "writes are off");
  const ledger = ledgerOf(target.effects);
  const row = ledger === null ? null : await ledger.get(threadKey, kind, key);
  const shadowRow = row?.detail?.[SHADOW_EFFECT_FLAG] === true;
  const liveKey = shadowRow ? `${key}${LIVE_KEY_SUFFIX}` : key;
  const usedKey = mode === "live" ? liveKey : key;
  if (usedKey !== liveKey && ledger !== null && options?.probe !== undefined) {
    // Nothing else in shadow mode looks at this row, so its answer is read now.
    if ((await ledger.get(threadKey, kind, liveKey))?.state === "attempted") {
      if ((await options.probe()).happened) await ledger.confirm(threadKey, kind, liveKey);
      else await ledger.release(threadKey, kind, liveKey, true);
    }
  }

  let heldBack = false;
  let left = false;
  const send = async (): Promise<T> => {
    const before = modeNow();
    const inShadow = (): boolean => before === "shadow" && modeNow() === "shadow";
    let value: T;
    try {
      value = await withFurtherSendCheck(
        () => Promise.resolve(),
        fn,
        () => {
          left = true;
        },
      );
    } catch (error) {
      // Nothing can have been sent, so the failed attempt does not have to be settled.
      if (inShadow()) await ledger?.release(threadKey, kind, usedKey, true);
      else if (!left && options?.lease !== undefined && ledger !== null)
        await releaseUnsent(ledger, { threadKey, kind, key: usedKey }, options.lease);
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
    if (taken.reserved) {
      const text = effect.text === undefined ? {} : shadowText(effect.text);
      await ledger.confirm(threadKey, kind, key, { ...text, [SHADOW_EFFECT_FLAG]: true });
    } else if (taken.existing.state !== "confirmed") {
      // Another worker took the key in the meantime, perhaps to write for real: not ours to overwrite.
      return { ran: false, state: taken.existing.state };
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
  readonly decide: WriteDecider;
  readonly deps: WriteGuardDeps;
  readonly context: ShadowContext;
}

/** `live` or `shadow`; anything else is logged as `effect.refused` and thrown. */
function decideOrRefuse(op: string, repo: RepoRef, state: GuardState): "live" | "shadow" {
  let mode: WriteMode;
  try {
    mode = state.decide(repo);
  } catch (cause) {
    state.deps.log.event("effect.refused", { op, repo: repo.slug, reason: "undecided" });
    throw new WriteRefusedError(op, repo.slug, "the mode could not be decided", { cause });
  }
  if (mode === "live" || mode === "shadow") return mode;
  state.deps.log.event("effect.refused", { op, repo: repo.slug, reason: "off" });
  throw new WriteRefusedError(op, repo.slug, "writes are off for this repository");
}

/**
 * The mode a write goes out in. `live` is answered only after the job's lease
 * was read and still held, and the mode is asked again after that read, which
 * takes a moment. A mode that is `shadow` first stays so for this write: it
 * can never go out without the lease being read.
 */
async function modeToSendIn(decide: () => "live" | "shadow"): Promise<"live" | "shadow"> {
  if (decide() === "shadow") return "shadow";
  await assertMaySend();
  return decide();
}

/**
 * Asks `decide` again right before each request of a write leaves, after the
 * job's own checks (`assertMayLeave`). The write may have waited behind others
 * for a while since the mode was decided.
 *
 * `sent: false` says for certain that nothing was sent, because the mode was
 * no longer allowed by then. When an earlier request of the same write had
 * left already, nobody knows how far it came: that is a {@link TransientError},
 * and the attempt is settled by reading.
 */
function whileAllowed(decide: () => unknown, isAllowed: (mode: unknown) => boolean = () => true) {
  const refused = new Error("the write mode changed before the request was sent");
  let left = false;
  const check = (): Promise<void> => {
    try {
      if (isAllowed(decide())) return Promise.resolve();
    } catch {
      // Off, or not to be decided: said again by the caller, who asks once more.
    }
    return Promise.reject(refused);
  };
  const noteLeaving = (): void => {
    left = true;
  };
  return {
    async send<T>(write: () => T | Promise<T>): Promise<SendResult<T>> {
      try {
        const value = await withFurtherSendCheck(check, async () => write(), noteLeaving);
        return { sent: true, value };
      } catch (error) {
        if (error !== refused) throw error;
        if (left) throw new TransientError(refused.message, { cause: error });
        return { sent: false, shadowed: true };
      }
    },
  };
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
    const decide = () => decideOrRefuse(op, would.repo, state);
    if ((await modeToSendIn(decide)) === "live") {
      const result = await whileAllowed(decide, (mode) => mode === "live").send(() =>
        send(...args),
      );
      if (result.sent) {
        const { value } = result;
        if (op === PUSH_CREDENTIALS_OP && typeof value === "object" && value !== null) {
          // Frozen, so the issued object cannot be given another secret afterwards.
          issuedPushCredentials.set(Object.freeze(value), repoKey(would.repo));
        }
        return value;
      }
      // The mode left live while the write waited, and nothing was sent: held back, or refused here.
      if (decide() === "live") throw new TransientError(`the write mode changed during ${op}`);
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
  const queue = host.mergeQueue;
  const leaveQueue = queue === undefined ? undefined : (pr: PrRef) => queue.dequeue(pr);
  const state: GuardState = { forgeId: host.forgeId, decide, deps, context, leaveQueue };
  const { writeSpacing } = host;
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
    ...(writeSpacing === undefined ? {} : { writeSpacing }),
    ...services,
  } as unknown as CodeHost;
  guards.set(guarded, state);
  return guarded;
}

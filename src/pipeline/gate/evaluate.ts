import type { JobKind } from "../../core/types.js";
import { readable, retryAtOf } from "../types/snapshot.js";
import type {
  ApprovalAsk,
  Blocker,
  GatePredicate,
  GateResult,
  PrSnapshot,
  StopKind,
  VoidedApprovals,
} from "../types.js";
import { DEFAULT_GATE_CONFIG, DEFAULT_PARK_EXPIRY_MS, DEFAULT_WAIT_EXPIRY_MS } from "./inputs.js";
import type { GateContext, GateInputs } from "./inputs.js";
import { inlineName } from "./predicateKit.js";
import { BASE_STACKED, UNIVERSAL_PREDICATES } from "./predicates.js";

type UnreadablePolicy = GatePredicate["onUnreadable"];
const STRICTNESS: Readonly<Record<UnreadablePolicy, number>> = { pass: 0, wait: 1, refuse: 2 };

/** Any gate predicate evaluated with a {@link GateContext}: built-in, composed from a policy, or advisory. */
export type AnyPredicate = GatePredicate<GateContext> & { readonly advisory?: boolean };

/**
 * What an unreadable input means for a predicate: the stricter of its own
 * policy and a configured one. Configuration never loosens, and `pass` is
 * honoured only on a predicate that declares itself `advisory`; on any other
 * it is read as `wait`, so a predicate cannot open the gate by omission.
 */
function unreadablePolicy(predicate: AnyPredicate, context: GateContext): UnreadablePolicy {
  const own =
    predicate.onUnreadable === "pass" && predicate.advisory !== true
      ? "wait"
      : predicate.onUnreadable;
  const configured = context.config.unreadable?.[predicate.id];
  if (configured === undefined) return own;
  return STRICTNESS[configured] > STRICTNESS[own] ? configured : own;
}

/** The blocker for a predicate with an unreadable input, or null when its policy lets it pass. */
function unreadableBlocker(
  predicate: AnyPredicate,
  snapshot: PrSnapshot,
  context: GateContext,
): Blocker | null {
  const missing = predicate.inputs.filter((field) => !snapshot[field].ok);
  if (missing.length === 0) return null;
  const rateLimited = missing.some((field) => {
    const read = snapshot[field];
    return !read.ok && read.why === "rate-limited";
  });
  const names = missing.join(", ");
  // The contract's `Readable` has no transient member yet; a gatherer that can tell one (see
  // `Read` in the checks module) may still report it, and it is honoured here.
  const transient = missing.every((field) => {
    const read = snapshot[field];
    const why: string = read.ok ? "" : read.why;
    return why === "transient";
  });
  if (transient) {
    // A timeout or a server error passes by itself: retry, say nothing. The worker bounds the retries.
    return {
      predicate: predicate.id,
      reason: "read-transient",
      message: `Could not read ${names} just now.`,
      stop: "retry",
    };
  }
  if (rateLimited) {
    // A rate limit is "not now": it is never an answer in either direction.
    const retryAt = retryAtOf(missing.map((field) => snapshot[field]));
    return {
      predicate: predicate.id,
      reason: "rate-limited",
      message: `Could not read ${names}: the code host is rate limiting.`,
      stop: "wait",
      ...(retryAt === null ? {} : { retryAt }),
    };
  }
  const policy = unreadablePolicy(predicate, context);
  if (policy === "pass") return null;
  return {
    predicate: predicate.id,
    reason: "unreadable",
    message: `Could not read ${names}.`,
    stop: policy,
  };
}

const RATE_LIMITED = "rate-limited";
/** When to look again after a rate limit that named no time: one minute. */
const RATE_LIMIT_RETRY_MS = 60_000;

/** `wait` reasons that await something the code host computes for the head, not a read that failed. */
const HEAD_BOUND_WAITS: ReadonlySet<string> = new Set(["mergeability-unknown"]);

/**
 * Bounds a quiet stop. A `park` or `wait` blocker gets the time at which it
 * stops being quiet: the configured limit after the wait on record for the
 * same reason began; with none on record, after the head was first seen for
 * a stop that awaits an event about the head, and after this snapshot
 * otherwise. A
 * blocker evaluated at or past that time is returned as a `refuse` with the
 * reason `<reason>-expired`, which posts one notice (once per reason and
 * head). Other stops are returned unchanged.
 *
 * Invariant: no `park` or `wait` leaves the gate without an expiry, so
 * nothing waits unbounded and in silence. Two never turn into a refusal. A
 * rate limit carries the time to come back (`retryAt`) instead. The wait for
 * the pull request this one is stacked on is counted anew at every look,
 * because the predicate itself ends it when that pull request is not open.
 */
export function boundStop(blocker: Blocker, snapshot: PrSnapshot, context: GateContext): Blocker {
  if (blocker.stop !== "park" && blocker.stop !== "wait") return blocker;
  if (blocker.reason === RATE_LIMITED) {
    // The code host said when to come back. Waiting for that is not a problem a person can fix.
    const retryAt = blocker.retryAt ?? new Date(snapshot.takenAt.getTime() + RATE_LIMIT_RETRY_MS);
    return { ...blocker, retryAt };
  }
  const general =
    blocker.stop === "park"
      ? (context.config.parkExpiryMs ?? DEFAULT_PARK_EXPIRY_MS)
      : (context.config.waitExpiryMs ?? DEFAULT_WAIT_EXPIRY_MS);
  const own = context.config.expiryMs?.[blocker.reason];
  const limit = own !== undefined && Number.isFinite(own) ? own : general;
  const waiting = context.inputs.waitingSince;
  const taken = snapshot.takenAt.getTime();
  if (blocker.reason === BASE_STACKED) {
    const limitMs = Math.max(limit, 1);
    return { ...blocker, expiresAt: new Date(taken + limitMs) };
  }
  const recorded = waiting?.reason === blocker.reason ? waiting.since.getTime() : Number.NaN;
  // What is awaited is an event about this head, so the head's age bounds it; a failed read is bounded from now.
  const aboutHead = blocker.stop === "park" || HEAD_BOUND_WAITS.has(blocker.reason);
  const seen = aboutHead ? (context.inputs.headSince?.getTime() ?? Number.NaN) : Number.NaN;
  const asked = Number.isNaN(recorded) ? seen : recorded;
  // A reviewer that a pause holds up is not late: its limit runs from the end of the pause.
  const pause =
    blocker.reason === "external-pending"
      ? context.inputs.externalPausedUntil?.getTime()
      : undefined;
  const start = pause === undefined || pause < asked ? asked : pause;
  // A start that is missing, unusable or in the future counts from now.
  const since = Number.isNaN(start) || start > taken ? taken : start;
  const expiresAt = new Date(since + Math.max(0, limit));
  if (taken < expiresAt.getTime()) return { ...blocker, expiresAt };
  return {
    predicate: blocker.predicate,
    reason: `${blocker.reason}-expired`,
    message: `${blocker.message} That has lasted longer than the configured limit.`,
    stop: "refuse",
  };
}

/**
 * What people are told when a predicate blocks because a change of the base
 * branch voided an approval, or nothing. That is the reason exactly when the
 * predicate answers something else with the approvals as they were given.
 */
function voidedApprovalText(
  predicate: AnyPredicate,
  blocker: Blocker,
  { voided, ...snapshot }: PrSnapshot,
  context: GateContext,
): string {
  if (voided === undefined) return "";
  const { from, to, before } = voided;
  const without = predicate.check({ ...snapshot, approval: readable(before) }, context);
  // The message counts too: it says how many approvals there are.
  if (without !== "pass" && without.message === blocker.message) return "";
  return ` The base branch changed from ${inlineName(from)} to ${inlineName(to)} after the approval. Please approve again.`;
}

/**
 * The approvals to ask for again after a change of the base voided them. Each
 * change is a reason of its own, because people answered the earlier request.
 * Until the change is on record nothing is asked. Pure.
 */
function askedAgain(asks: readonly ApprovalAsk[], voided: VoidedApprovals): readonly ApprovalAsk[] {
  return voided.noted ? asks.map((ask) => ({ ...ask, id: `${ask.id}@${voided.at}` })) : [];
}

/**
 * Evaluates predicates in order over one snapshot.
 *
 * Invariants:
 * - The result is `pass` only when every predicate passed and the head is
 *   readable; the pass names that head, and a merge must use it as the
 *   expected head.
 * - A predicate's `check` runs only when all its declared inputs are
 *   readable. An unreadable input yields the predicate's stated outcome, and
 *   a rate-limited read is always a wait: "could not read" is never "absent".
 * - Blockers are returned in predicate order; the first one decides what
 *   happens (see {@link decideStop}). Evaluation ends at the first `skip`,
 *   because nothing after it can matter and nothing after it should be said.
 * - Every `park` and `wait` blocker carries an expiry and becomes a refusal
 *   past it (see {@link boundStop}).
 */
export function evaluateGate(
  predicates: readonly AnyPredicate[],
  snapshot: PrSnapshot,
  context: GateContext,
): GateResult {
  const blockers: Blocker[] = [];
  for (const predicate of predicates) {
    const unreadable = unreadableBlocker(predicate, snapshot, context);
    if (unreadable !== null) {
      blockers.push(boundStop(unreadable, snapshot, context));
      continue;
    }
    // A predicate whose unreadable inputs are allowed to pass is not run on them.
    if (predicate.inputs.some((field) => !snapshot[field].ok)) continue;
    const result = predicate.check(snapshot, context);
    if (result === "pass") continue;
    const said = voidedApprovalText(predicate, result, snapshot, context);
    const { voided } = snapshot;
    const again =
      said === "" || voided === undefined || result.asks === undefined
        ? {}
        : { asks: askedAgain(result.asks, voided) };
    const blocker = { ...result, message: `${result.message}${said}`, ...again };
    blockers.push(boundStop(blocker, snapshot, context));
    if (result.stop === "skip") break;
  }
  if (blockers.length > 0) return { kind: "blocked", blockers };
  if (!snapshot.pr.ok) {
    return {
      kind: "blocked",
      blockers: [
        boundStop(
          {
            predicate: "head",
            reason: snapshot.pr.why === "rate-limited" ? "rate-limited" : "unreadable",
            message: "Could not read the pull request head.",
            stop: "wait",
          },
          snapshot,
          context,
        ),
      ],
    };
  }
  return { kind: "pass", head: snapshot.pr.value.headSha };
}

/**
 * Builds the gate function for one decision: the universal predicates (or a
 * composed list that extends them) bound to the other modules' results for
 * the snapshot's head.
 *
 * This is the merge-eligibility rule. The merge step does not keep a second
 * one: `mergeEligibility` (exported from `src/pipeline/types.ts`) takes this
 * function's result on freshly read facts (`readEligibility`) and adds only
 * what the merge alone knows.
 *
 * @param inputs The other modules' results for the head the snapshot will show.
 * @param predicates Defaults to {@link UNIVERSAL_PREDICATES}.
 */
export function universalGate(
  inputs: GateInputs,
  config: GateContext["config"] = DEFAULT_GATE_CONFIG,
  predicates: readonly AnyPredicate[] = UNIVERSAL_PREDICATES,
): (snapshot: PrSnapshot) => GateResult {
  return (snapshot) => evaluateGate(predicates, snapshot, { config, inputs });
}

/**
 * The check made on a new snapshot immediately before the merge is written.
 *
 * Invariants:
 * - A merge is written only when the predicates pass on facts read after the
 *   gate passed AND the head is still the head the gate passed for. A moved
 *   head ends the attempt quietly: the push that moved it starts its own
 *   review.
 * - The predicates are the SAME list the gate evaluated, all of them. A
 *   predicate a policy added is checked here exactly as it was at the gate.
 *   There is no default list and no default configuration: the caller
 *   passes what the gate was given, or uses {@link createGate}, which binds
 *   one list to both.
 */
export function recheckAtMerge(
  snapshot: PrSnapshot,
  inputs: GateInputs,
  expectedHead: string,
  config: GateContext["config"],
  predicates: readonly AnyPredicate[],
): GateResult {
  if (snapshot.pr.ok && snapshot.pr.value.headSha !== expectedHead) {
    return {
      kind: "blocked",
      blockers: [
        {
          predicate: "head",
          reason: "head-moved",
          message: "The head changed after the gate passed.",
          stop: "skip",
        },
      ],
    };
  }
  return evaluateGate(predicates, snapshot, { config, inputs });
}

/** One predicate list and one configuration, bound to both evaluations of a merge decision. */
export interface Gate {
  /** The gate's decision on a snapshot. */
  evaluate(snapshot: PrSnapshot, inputs: GateInputs): GateResult;
  /** The same predicates on a new snapshot and freshly read inputs, for the head the gate passed for. */
  recheck(snapshot: PrSnapshot, inputs: GateInputs, expectedHead: string): GateResult;
}

/**
 * Binds a predicate list and a configuration once, so the gate and the check
 * at the merge point cannot be given different lists.
 */
export function createGate(
  config: GateContext["config"] = DEFAULT_GATE_CONFIG,
  predicates: readonly AnyPredicate[] = UNIVERSAL_PREDICATES,
): Gate {
  return {
    evaluate: (snapshot, inputs) => evaluateGate(predicates, snapshot, { config, inputs }),
    recheck: (snapshot, inputs, expectedHead) =>
      recheckAtMerge(snapshot, inputs, expectedHead, config, predicates),
  };
}

/**
 * What the loop does with a gate result. Exactly one of these per decision:
 * the stop taxonomy is closed.
 */
export type GateDecision =
  | { readonly kind: "merge"; readonly head: string }
  | {
      readonly kind: Exclude<StopKind, "route">;
      readonly blocker: Blocker;
      readonly blockers: readonly Blocker[];
      /** True exactly for `refuse`: the one stop that posts a notice, once per (reason, head). */
      readonly notice: boolean;
    }
  | {
      readonly kind: "route";
      readonly routeTo: JobKind;
      readonly blocker: Blocker;
      readonly blockers: readonly Blocker[];
      readonly notice: false;
    };

/**
 * Maps a gate result to the stop taxonomy. The first blocker decides.
 *
 * Invariant: in the gate, only `refuse` posts a notice (the general rule by
 * stop kind is invariant 7 in `AGENTS.md`; the gate's predicates park and
 * wait only for machine events). `skip`, `wait`, `retry`, `park`
 * and `route` are not ends: something else is already due to happen (an
 * event, a timer, another job), so saying anything would be noise. A
 * `route` blocker without a target is a programming error and is refused
 * rather than silently dropped.
 */
export function decideStop(result: GateResult): GateDecision {
  if (result.kind === "pass") return { kind: "merge", head: result.head };
  const blocker = result.blockers[0];
  if (blocker === undefined) {
    throw new TypeError("a blocked gate result must carry at least one blocker");
  }
  const blockers = result.blockers;
  if (blocker.stop === "route") {
    return blocker.routeTo === undefined
      ? { kind: "refuse", blocker, blockers, notice: true }
      : { kind: "route", routeTo: blocker.routeTo, blocker, blockers, notice: false };
  }
  return { kind: blocker.stop, blocker, blockers, notice: blocker.stop === "refuse" };
}

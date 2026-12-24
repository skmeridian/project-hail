import type { JobKind } from "../../core/types.js";
import type {
  Blocker,
  GatePredicate,
  GateResult,
  MergeEligibility,
  PrSnapshot,
  StopKind,
} from "../types.js";
import { DEFAULT_GATE_CONFIG } from "./inputs.js";
import type { GateContext, GateInputs } from "./inputs.js";
import { UNIVERSAL_PREDICATES } from "./predicates.js";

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
  if (rateLimited) {
    // A rate limit is "not now": it is never an answer in either direction.
    return {
      predicate: predicate.id,
      reason: "rate-limited",
      message: `Could not read ${names}: the code host is rate limiting.`,
      stop: "wait",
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
      blockers.push(unreadable);
      continue;
    }
    // A predicate whose unreadable inputs are allowed to pass is not run on them.
    if (predicate.inputs.some((field) => !snapshot[field].ok)) continue;
    const result = predicate.check(snapshot, context);
    if (result === "pass") continue;
    blockers.push(result);
    if (result.stop === "skip") break;
  }
  if (blockers.length > 0) return { kind: "blocked", blockers };
  if (!snapshot.pr.ok) {
    return {
      kind: "blocked",
      blockers: [
        {
          predicate: "head",
          reason: snapshot.pr.why === "rate-limited" ? "rate-limited" : "unreadable",
          message: "Could not read the pull request head.",
          stop: "wait",
        },
      ],
    };
  }
  return { kind: "pass", head: snapshot.pr.value.headSha };
}

/**
 * Builds the {@link MergeEligibility} function for one decision: the
 * universal predicates (or a composed list that extends them) bound to the
 * other modules' results for the snapshot's head.
 *
 * The contract asks for one eligibility rule shared by the gate, reconcile,
 * routing and re-drive. This is the form of that rule over `GatePredicate`s;
 * callers must share one instance per decision and not assemble their own
 * predicate lists.
 *
 * @param inputs The other modules' results for the head the snapshot will show.
 * @param predicates Defaults to {@link UNIVERSAL_PREDICATES}.
 */
export function universalGate(
  inputs: GateInputs,
  config: GateContext["config"] = DEFAULT_GATE_CONFIG,
  predicates: readonly AnyPredicate[] = UNIVERSAL_PREDICATES,
): MergeEligibility {
  return (snapshot) => evaluateGate(predicates, snapshot, { config, inputs });
}

/** The predicates evaluated again at the merge point. */
export function recheckSubset<P extends AnyPredicate>(predicates: readonly P[]): readonly P[] {
  return predicates.filter((predicate) => predicate.recheckAtMerge === true);
}

/**
 * The check made on a new snapshot immediately before the merge is written.
 *
 * Invariant: a merge is written only when the re-check predicates pass on
 * facts read after the gate passed AND the head is still the head the gate
 * passed for. A moved head ends the attempt quietly: the push that moved it
 * starts its own review.
 */
export function recheckAtMerge(
  snapshot: PrSnapshot,
  inputs: GateInputs,
  expectedHead: string,
  config: GateContext["config"] = DEFAULT_GATE_CONFIG,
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
  return evaluateGate(recheckSubset(UNIVERSAL_PREDICATES), snapshot, { config, inputs });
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

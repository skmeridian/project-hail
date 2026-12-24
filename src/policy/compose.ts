import type { Blocker, GatePredicate, PrSnapshot } from "../pipeline/types.js";
import { callRule, policyErrorBlocker, qualifiedId } from "./guard.js";
import type { LoadedPolicy, PolicyBlock, PolicyGatePredicate } from "./types.js";

/** Thrown when the gate cannot be composed safely. Start-up must stop on it. */
export class PolicyCompositionError extends Error {
  override readonly name = "PolicyCompositionError";
}

/** What `composeGate` needs besides the predicates. */
export interface ComposeOptions {
  /**
   * Ids of the built-in predicates that must always be in the gate (consent,
   * hold, review bound to head, secrets). Composition refuses to produce a
   * gate without them.
   */
  readonly invariantIds: readonly string[];
}

const REASON = /^[a-z][a-z0-9-]{0,63}$/;

function isBlock(value: unknown): value is "pass" | PolicyBlock {
  if (value === "pass") return true;
  if (typeof value !== "object" || value === null) return false;
  const { reason, message } = value as { reason?: unknown; message?: unknown };
  return (
    typeof reason === "string" &&
    REASON.test(reason) &&
    typeof message === "string" &&
    message.trim().length > 0 &&
    message.length <= 500 &&
    !/[\r\n]/.test(message)
  );
}

/**
 * Turns a plugin predicate into a `GatePredicate` that fails closed. Hail
 * builds the blocker itself (id, stop kind and route come from the validated
 * declaration, not from what `check` returns), and a `check` that throws or
 * returns anything unexpected is a `refuse` blocker, never a pass.
 */
export function guardPredicate(policyName: string, predicate: PolicyGatePredicate): GatePredicate {
  const id = qualifiedId(policyName, predicate.id);
  const { onFail } = predicate;
  return {
    id,
    inputs: predicate.inputs,
    onUnreadable: predicate.onUnreadable,
    onFail,
    ...(predicate.recheckAtMerge === undefined ? {} : { recheckAtMerge: predicate.recheckAtMerge }),
    check(snapshot: PrSnapshot): "pass" | Blocker {
      const result = callRule(id, (copy: PrSnapshot) => predicate.check(copy), snapshot, isBlock);
      if (!result.ok) return policyErrorBlocker([result.fault]);
      if (result.value === "pass") return "pass";
      const { reason, message } = result.value;
      return typeof onFail === "string"
        ? { predicate: id, reason, message, stop: onFail }
        : { predicate: id, reason, message, stop: "route", routeTo: onFail.route };
    },
  };
}

/**
 * Builds the gate: every built-in predicate, unchanged and in its original
 * order, followed by the plugins' predicates.
 *
 * This is where "plugins add or tighten, never remove or weaken" is
 * enforced. The built-in objects are passed through by identity, so no
 * plugin code runs inside them; plugin predicates only ever follow them, so
 * the first-blocker rule cannot let a plugin answer before consent or a hold
 * is checked; and since every predicate must pass, an extra predicate can
 * only block. Plugin order is deterministic: `order`, then load order, then
 * declaration order.
 */
export function composeGate(
  builtIns: readonly GatePredicate[],
  policies: readonly LoadedPolicy[],
  options: ComposeOptions,
): GatePredicate[] {
  const ids = new Set<string>();
  for (const predicate of builtIns) {
    if (ids.has(predicate.id)) {
      throw new PolicyCompositionError(`built-in predicate "${predicate.id}" appears twice`);
    }
    ids.add(predicate.id);
  }
  for (const id of options.invariantIds) {
    if (!ids.has(id)) {
      throw new PolicyCompositionError(`invariant predicate "${id}" is missing from the gate`);
    }
  }

  const added: { order: number; predicate: GatePredicate }[] = [];
  for (const policy of policies) {
    for (const predicate of policy.definition.gatePredicates ?? []) {
      const guarded = guardPredicate(policy.name, predicate);
      if (ids.has(guarded.id)) {
        throw new PolicyCompositionError(`predicate id "${guarded.id}" is already in the gate`);
      }
      ids.add(guarded.id);
      added.push({ order: predicate.order ?? 0, predicate: guarded });
    }
  }
  // Array.prototype.sort is stable, so equal orders keep load and declaration order.
  added.sort((left, right) => left.order - right.order);
  return [...builtIns, ...added.map((entry) => entry.predicate)];
}

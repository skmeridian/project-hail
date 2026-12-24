import type { Blocker } from "../pipeline/types.js";
import { POLICY_ERROR_REASON } from "./types.js";
import type { PolicyFault } from "./types.js";

/** The effective id of a plugin rule. Built-in ids never contain `/`, so a plugin id cannot collide with one. */
export function qualifiedId(policyName: string, ruleId: string): string {
  return `${policyName}/${ruleId}`;
}

/** The outcome of calling plugin code: its return value, or the fault that replaced it. */
export type Guarded<T> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly fault: PolicyFault };

function describeError(error: unknown): string {
  // Only the class name: a message could quote pull request text.
  return error instanceof Error ? `threw ${error.constructor.name}` : "threw a non-error value";
}

/**
 * Calls one plugin function with a private deep copy of its input and
 * catches everything it throws. The copy means a plugin cannot change the
 * snapshot other predicates judge (for example to flip a consent flag); the
 * catch means a broken plugin becomes a reported fault instead of an
 * unhandled error. `accept` rejects any return value of the wrong shape,
 * including a promise, since rules are synchronous and do no IO.
 */
export function callRule<Input, Output>(
  rule: string,
  fn: (input: Input) => unknown,
  input: Input,
  accept: (value: unknown) => value is Output,
): Guarded<Output> {
  try {
    const value = fn(structuredClone(input));
    if (accept(value)) return { ok: true, value };
    return { ok: false, fault: { rule, detail: "returned an invalid value" } };
  } catch (error) {
    return { ok: false, fault: { rule, detail: describeError(error) } };
  }
}

/**
 * The blocker for faulty plugin rules: always `refuse`, always the one
 * `policy-error` reason, so a broken plugin stops the pull request with
 * exactly one notice per head and can never be read as a pass.
 */
export function policyErrorBlocker(faults: readonly [PolicyFault, ...PolicyFault[]]): Blocker {
  const rules = [...new Set(faults.map((fault) => fault.rule))].join(", ");
  return {
    predicate: faults[0].rule,
    reason: POLICY_ERROR_REASON,
    message: `A policy plugin rule failed to run (${rules}), so Hail stopped rather than guess. An operator needs to fix or remove the plugin.`,
    stop: "refuse",
  };
}

/** The blocker for the faults collected by a rule evaluation, or null when there were none. */
export function faultBlocker(faults: readonly PolicyFault[]): Blocker | null {
  const [first, ...rest] = faults;
  return first === undefined ? null : policyErrorBlocker([first, ...rest]);
}

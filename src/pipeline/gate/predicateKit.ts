import type { InvariantPredicate, Readable, StopKind, StrictBlocker } from "../types.js";
import type { GateContext } from "./inputs.js";

/**
 * A gate predicate over the snapshot and the other modules' results. Every
 * universal predicate guards an invariant, so none can be written to pass on
 * an unreadable input.
 */
export type Predicate = InvariantPredicate<GateContext>;

/**
 * Reads a snapshot field inside a predicate's `check`. The evaluator calls
 * `check` only when every declared input is readable, so reaching the throw
 * means a predicate read a field it did not declare.
 */
export function need<T>(field: Readable<T>): T {
  if (!field.ok) throw new TypeError("gate predicate read an input it did not declare");
  return field.value;
}

export function block(
  predicate: string,
  reason: string,
  message: string,
  stop: Exclude<StopKind, "route">,
): StrictBlocker {
  return { predicate, reason, message, stop };
}

/**
 * The blocker for a value read inside `check` that could not be read: a
 * transient failure is retried quietly, anything else waits (with an expiry).
 */
export function unread(
  predicate: string,
  read: { readonly why: string; readonly retryAt?: Date },
  message: string,
): StrictBlocker {
  if (read.why === "transient") return block(predicate, "read-transient", message, "retry");
  if (read.why === "rate-limited" && read.retryAt !== undefined) {
    return { ...block(predicate, "rate-limited", message, "wait"), retryAt: read.retryAt };
  }
  return block(
    predicate,
    read.why === "rate-limited" ? "rate-limited" : "unreadable",
    message,
    "wait",
  );
}

/** A short untrusted name as inline code: only characters a path or a rule type needs, and cut. Pure. */
export function inlineName(name: string): string {
  return `\`${cleanName(name)}\``;
}

/** The name of {@link inlineName} without the code marks. Pure. */
export function cleanName(name: string): string {
  const clean = name.replace(/[^\w./ -]/gu, "?");
  return clean.length > 120 ? `${clean.slice(0, 120)}...` : clean;
}

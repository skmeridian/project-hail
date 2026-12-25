/**
 * Pipeline contracts: the fresh snapshot a decision is made on, the gate
 * predicates that judge it, the structured results agents hand back, and the
 * notices posted when the loop stops.
 *
 * This file only re-exports; each topic lives in `./types/`.
 */
export * from "./types/snapshot.js";
export * from "./types/gate.js";
export * from "./types/results.js";
export * from "./types/notices.js";
// THE merge-eligibility rule. It lives with the merge engine and is part of the
// pipeline contract: gate, merge, reconcile and re-drive all import it from here.
export { MERGE_PRECONDITIONS, mergeEligibility } from "./merge/preconditions.js";
export type { MergePrecondition, PreconditionContext } from "./merge/preconditions.js";

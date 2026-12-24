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

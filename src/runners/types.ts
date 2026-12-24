/**
 * Agent runner contracts. A runner turns "run this role with this prompt in
 * this workspace" into a result. Three families share these contracts: CLI
 * adapters (declarative specs for vendor and open agent CLIs), in-process
 * runners that speak a model API directly, and mixed setups of both.
 *
 * This file only re-exports; each topic lives in `./types/`.
 */
export * from "./types/run.js";
export * from "./types/auth.js";
export * from "./types/runner.js";
export * from "./types/process.js";
export * from "./types/assignment.js";

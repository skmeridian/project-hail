/**
 * The merge engine's decisions: preconditions, the plan, merge windows, base
 * drift, the commit message, reading the result, and the merge queue. Pure;
 * the handler that performs the writes supplies `MergeExecutorDeps`.
 */
export * from "./types.js";
export * from "./window.js";
export * from "./drift.js";
export * from "./commitMessage.js";
export * from "./preconditions.js";
export * from "./plan.js";
export * from "./result.js";
export * from "./queue.js";
export * from "./executor.js";

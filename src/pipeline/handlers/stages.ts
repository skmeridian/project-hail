import type { JobKind, NewJob } from "../../core/types.js";

import type { LoopQuestion, LoopStep, StagePolicy } from "./deps.js";

/** The job kinds a thread moves through after a change, in order. The gate is always last and always on. */
export const STAGE_KINDS = ["run.internal-review", "run.external-review", "run.merge"] as const;

/** One of {@link STAGE_KINDS}. */
export type StageKind = (typeof STAGE_KINDS)[number];

function enabled(kind: StageKind, policy: StagePolicy): boolean {
  if (kind === "run.internal-review") return policy.internal !== "off";
  if (kind === "run.external-review") return policy.external !== "off";
  return true;
}

/** Where a thread starts after a change: a stage, or the measuring that comes before the external review. */
export type FirstStep = StageKind | "run.measure";

/**
 * The first step a repository runs: internal review, else external review,
 * else the merge gate. Pure.
 *
 * Invariants:
 * - A stage that configuration turned off is never returned, so no model is
 *   called for it; and there is always an answer, because the gate cannot be
 *   turned off.
 * - Without an internal review nothing before the external one has a checkout,
 *   so the thread starts with `run.measure`, which only a worker with a
 *   workspace claims.
 */
export function firstStage(policy: StagePolicy): FirstStep {
  return entryOf(STAGE_KINDS.find((kind) => enabled(kind, policy)) ?? "run.merge", policy);
}

/**
 * The step a thread enters `stage` by: `run.measure` before an external
 * review where the internal one is switched off, else the stage itself. Pure.
 */
export function entryOf<K extends JobKind>(stage: K, policy: StagePolicy): K | "run.measure" {
  return stage === "run.external-review" && policy.internal === "off" ? "run.measure" : stage;
}

/**
 * Leaves the measuring out where the governor answered from a stored size:
 * the external review is a short job again. `unmeasured` is the governor's
 * word that no size is stored for this head and base tip. Pure.
 */
export function skipMeasured(kind: JobKind, unmeasured: boolean | undefined): JobKind {
  return kind === "run.measure" && unmeasured !== true ? "run.external-review" : kind;
}

/** The first enabled stage after `stage`, or null after the gate. Pure. */
export function stageAfter(stage: StageKind, policy: StagePolicy): StageKind | null {
  const rest = STAGE_KINDS.slice(STAGE_KINDS.indexOf(stage) + 1);
  return rest.find((kind) => enabled(kind, policy)) ?? null;
}

/**
 * The job that runs one step of a thread at one head.
 *
 * Invariant: the dedupe key carries no head, so a newer head replaces a
 * queued step instead of queueing a second one, and the payload names the
 * head the step was decided on. The handler still re-reads the head.
 */
export function stepJob(kind: JobKind, threadKey: string, headSha: string): NewJob {
  return { kind, threadKey, dedupeKey: `${threadKey}:${kind}`, payload: { headSha } };
}

/** Ends the key of the gate's look at the end of a wait for a scan. It is hours away, and the scan wakes the gate itself. */
export const OVERDUE_LOOK = ":scan-overdue";

const LOOP_STEPS: Partial<Record<JobKind, LoopStep>> = {
  "run.internal-review": "review",
  "run.external-review": "external",
  "run.measure": "external",
  "run.fixer": "fix",
  "run.update-branch": "update",
  "run.resolve-conflict": "update",
};

/**
 * What the governor must know about an update besides its step: whether a
 * model would resolve a conflict, or the host merges alone.
 */
export function updateFacts(kind: JobKind): Pick<LoopQuestion, "conflict"> {
  return loopStepOf(kind) === "update" ? { conflict: kind === "run.resolve-conflict" } : {};
}

/**
 * The one adapter between job kinds and the loop governor's step names.
 * Null: the kind is not a round (the gate, a merge, a notice) and the
 * governor is not asked about it.
 */
export function loopStepOf(kind: JobKind): LoopStep | null {
  return LOOP_STEPS[kind] ?? null;
}

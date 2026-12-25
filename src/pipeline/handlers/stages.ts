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

/**
 * The first stage a repository runs: internal review, else external review,
 * else the merge gate. Pure.
 *
 * Invariant: a stage that configuration turned off is never returned, so no
 * model is called for it; and there is always an answer, because the gate
 * cannot be turned off.
 */
export function firstStage(policy: StagePolicy): StageKind {
  return STAGE_KINDS.find((kind) => enabled(kind, policy)) ?? "run.merge";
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

const LOOP_STEPS: Partial<Record<JobKind, LoopStep>> = {
  "run.internal-review": "review",
  "run.external-review": "external",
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

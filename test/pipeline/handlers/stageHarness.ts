import type { JobKind } from "../../../src/core/types.js";
import { externalReviewHandler } from "../../../src/pipeline/handlers/externalReview.js";
import type { HandlerFactory } from "../../../src/pipeline/handlers/registry.js";
import type { ExternalReviewSetup, StageDeps } from "../../../src/pipeline/handlers/stageKit.js";
import type { AgentReviewRecord } from "../../../src/reviewers/types.js";
import { MemoryVerdictLog } from "../../fakes/memoryVerdictLog.js";
import { createHarness } from "./harness.js";
import type { Harness, HarnessOptions } from "./harness.js";

/** The handler harness with the stage handlers registered on the stage bundle. */
export interface StageHarness extends Harness {
  readonly stage: StageDeps;
  readonly verdicts: MemoryVerdictLog;
  /** The reviewer chain `deps.externalReview` returns; null: none configured. */
  setup: ExternalReviewSetup | null;
  /** What the host recorded for `agent` reviewers, in any head. */
  reviewsByAgents: readonly AgentReviewRecord[];
  /** Names of the logged events, in order. */
  events(): string[];
}

/** Builds the stage harness. Extra members of the stage bundle come from `extra`. */
export function createStageHarness(
  options: HarnessOptions = {},
  extra: (h: StageHarness) => Partial<StageDeps> = () => ({}),
  factories: (stage: () => StageDeps) => Partial<Record<JobKind, HandlerFactory>> = () => ({}),
): StageHarness {
  const stageOf = (): StageDeps => harness.stage;
  const base = createHarness({
    ...options,
    factories: {
      "run.external-review": () => externalReviewHandler(stageOf()),
      ...factories(stageOf),
      ...options.factories,
    },
  });
  const verdicts = new MemoryVerdictLog(() => base.clock.now());
  const added: Omit<StageHarness, keyof Harness> = {
    verdicts,
    setup: null,
    reviewsByAgents: [],
    events: () => base.log.events.map((entry) => entry.name),
    stage: undefined as unknown as StageDeps,
  };
  const harness: StageHarness = Object.assign(base, added);
  const stage: StageDeps = {
    ...base.deps,
    verdicts,
    externalReview: () => harness.setup,
    agentReviews: () => Promise.resolve(harness.reviewsByAgents),
    ...extra(harness),
  };
  Object.assign(harness, { stage });
  return harness;
}

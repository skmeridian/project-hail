import type { JobKind } from "../../../src/core/types.js";
import type { PullRequest } from "../../../src/forge/types.js";
import type { HandlerFactory } from "../../../src/pipeline/handlers/registry.js";
import type { ExternalReviewSetup } from "../../../src/pipeline/handlers/stageKit.js";
import { stageFactories } from "../../../src/pipeline/handlers/stageRegistry.js";
import type {
  GateAdvisory,
  GateDeps,
  GateFactSources,
  GateRuleFacts,
} from "../../../src/pipeline/handlers/gateFacts.js";
import type { Notice, PrSnapshot } from "../../../src/pipeline/types.js";
import { DEFAULT_GATE_CONFIG } from "../../../src/pipeline/gate/index.js";
import type { ChecksInput, GateConfig, ScanInput } from "../../../src/pipeline/gate/index.js";
import { gateForMerge } from "../../../src/pipeline/merge/index.js";
import type { MergeCapabilities, MergeConfig } from "../../../src/pipeline/merge/index.js";
import type { AnyPredicate } from "../../../src/pipeline/gate/evaluate.js";
import { UNIVERSAL_PREDICATES } from "../../../src/pipeline/gate/index.js";
import { CAPS, CONFIG } from "../merge/fixtures.js";
import type { AgentReviewRecord } from "../../../src/reviewers/types.js";
import { MemoryVerdictLog } from "../../fakes/memoryVerdictLog.js";
import { createHarness } from "./harness.js";
import type { Harness, HarnessOptions } from "./harness.js";

/** What composition builds from the optional rules for one decision. */
export interface ComposedRules {
  readonly predicates: readonly AnyPredicate[];
  advisories(snapshot: PrSnapshot): readonly GateAdvisory[];
  notice(notice: Notice): Notice;
}

/** The handler harness with the stage handlers registered on the stage bundle. */
export interface StageHarness extends Harness {
  readonly stage: GateDeps;
  readonly verdicts: MemoryVerdictLog;
  /** The reviewer chain `deps.externalReview` returns; null: none configured. */
  setup: ExternalReviewSetup | null;
  /** What the fact sources answer; a test changes a field to change the fact. */
  world: {
    checks: ChecksInput["verdict"];
    /** The commit the checks verdict names; null: the pull request's head. */
    checksHead: string | null;
    secrets: ScanInput["outcome"];
    vulnerabilities: ScanInput["outcome"];
    budgetStopped: boolean;
    verifiedFixes: string[];
    killSwitch: boolean;
  };
  /** The repository's gate settings, merge policy, capabilities and predicate list. */
  gateConfig: GateConfig;
  mergeConfig: MergeConfig;
  capabilities: MergeCapabilities;
  predicates: readonly AnyPredicate[];
  /**
   * Composes the gate from the rule facts of one decision, as composition code
   * does with the optional rules. Null: `predicates`, `advisories`, `template`.
   */
  composeRules: ((facts: GateRuleFacts) => ComposedRules) | null;
  /** The rule facts each gate was built from, in order. */
  ruleFacts: GateRuleFacts[];
  /** What the advisory rules say for the facts of one decision. */
  advisories: (rules: GateRuleFacts) => readonly GateAdvisory[];
  /** The notice templates composition would apply. */
  template: (notice: Notice) => Notice;
  /** What the host recorded for `agent` reviewers, in any head. */
  reviewsByAgents: readonly AgentReviewRecord[];
  /** The job each scan was asked for with, in order. */
  scanJobs: Parameters<GateFactSources["scans"]>[1][];
  /** What happens while a scan runs. */
  duringScan: (pr: PullRequest) => Promise<void>;
  /** Names of the logged events, in order. */
  events(): string[];
}

/** Every stage handler, each built from the stage bundle when the job runs. */
function lazy(stage: () => GateDeps): Partial<Record<JobKind, HandlerFactory>> {
  const kinds: JobKind[] = ["run.external-review", "run.merge"];
  return Object.fromEntries(
    kinds.map((kind) => [
      kind,
      (): ReturnType<HandlerFactory> => {
        const factory = stageFactories(stage())[kind];
        if (factory === undefined) throw new Error(`no stage handler for ${kind}`);
        return factory(stage());
      },
    ]),
  );
}

/** Builds the stage harness. Extra members of the stage bundle come from `extra`. */
export function createStageHarness(
  options: HarnessOptions = {},
  extra: (h: StageHarness) => Partial<GateDeps> = () => ({}),
  factories: (stage: () => GateDeps) => Partial<Record<JobKind, HandlerFactory>> = () => ({}),
): StageHarness {
  const stageOf = (): GateDeps => harness.stage;
  const base = createHarness({
    ...options,
    factories: {
      ...lazy(stageOf),
      ...factories(stageOf),
      ...options.factories,
    },
  });
  const verdicts = new MemoryVerdictLog(() => base.clock.now());
  const added: Omit<StageHarness, keyof Harness> = {
    verdicts,
    setup: null,
    world: {
      checks: "green",
      checksHead: null,
      secrets: "clean",
      vulnerabilities: "clean",
      budgetStopped: false,
      verifiedFixes: [],
      killSwitch: false,
    },
    gateConfig: { ...DEFAULT_GATE_CONFIG, internalReview: "off", allowUnreviewed: true },
    mergeConfig: CONFIG,
    capabilities: CAPS,
    predicates: UNIVERSAL_PREDICATES,
    composeRules: null,
    ruleFacts: [],
    advisories: () => [],
    template: (notice) => notice,
    reviewsByAgents: [],
    scanJobs: [],
    duringScan: () => Promise.resolve(),
    events: () => base.log.events.map((entry) => entry.name),
    stage: undefined as unknown as GateDeps,
  };
  const harness: StageHarness = Object.assign(base, added);
  const facts: GateFactSources = {
    checks: (pr) =>
      Promise.resolve({
        head: harness.world.checksHead ?? pr.headSha,
        verdict: harness.world.checks,
      }),
    scans: async (pr, job) => {
      harness.scanJobs.push(job);
      await harness.duringScan(pr);
      return {
        secrets: { head: pr.headSha, outcome: harness.world.secrets },
        vulnerabilities: { head: pr.headSha, outcome: harness.world.vulnerabilities },
      };
    },
    budget: () => Promise.resolve({ stopped: harness.world.budgetStopped, statuses: [] }),
    body: () =>
      Promise.resolve({ trusted: true, lastEditor: "alice", specLines: [], requiredEvidence: [] }),
    trustedIds: () => ["u-alice", "u-mona"],
    fixVerified: (_scope, _threadKey, sha) =>
      Promise.resolve(harness.world.verifiedFixes.some((known) => known.startsWith(sha))),
    killSwitch: () => Promise.resolve(harness.world.killSwitch),
  };
  const stage: GateDeps = {
    ...base.deps,
    verdicts,
    externalReview: () => harness.setup,
    gateFor: (_repo, rules) => {
      harness.ruleFacts.push(rules);
      const composed = harness.composeRules?.(rules);
      const predicates = composed?.predicates ?? harness.predicates;
      return {
        gate: gateForMerge(harness.mergeConfig, harness.gateConfig, predicates),
        merge: harness.mergeConfig,
        capabilities: harness.capabilities,
        advisories: (snapshot) => composed?.advisories(snapshot) ?? harness.advisories(rules),
        notice: (notice) => composed?.notice(notice) ?? harness.template(notice),
      };
    },
    facts,
    agentReviews: () => Promise.resolve(harness.reviewsByAgents),
    ...extra(harness),
  };
  Object.assign(harness, { stage });
  return harness;
}

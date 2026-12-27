import type { JobKind } from "../../../src/core/types.js";
import type { HandlerFactory } from "../../../src/pipeline/handlers/registry.js";
import type { ExternalReviewSetup } from "../../../src/pipeline/handlers/stageKit.js";
import { externalAgentHandler } from "../../../src/pipeline/handlers/externalAgent.js";
import { externalReviewHandler } from "../../../src/pipeline/handlers/externalReview.js";
import { gateHandler } from "../../../src/pipeline/handlers/gate.js";
import { mergeHandler } from "../../../src/pipeline/handlers/merge.js";
import { reviewCheckHandler } from "../../../src/pipeline/handlers/reviewLook.js";
import { followOff } from "../../../src/pipeline/handlers/runWatch.js";
import { scanHandler } from "../../../src/pipeline/handlers/scanStep.js";
import type {
  GateAdvisory,
  GateDeps,
  GateFactSources,
  GateRuleFacts,
} from "../../../src/pipeline/handlers/gateFacts.js";
import type { Notice, PrSnapshot } from "../../../src/pipeline/types.js";
import { DEFAULT_GATE_CONFIG, NO_HOST_RULES } from "../../../src/pipeline/gate/index.js";
import type { ChecksInput, GateConfig, HostRules } from "../../../src/pipeline/gate/index.js";
import type { ScanInput } from "../../../src/pipeline/gate/index.js";
import { gateForMerge, needsUpToDate } from "../../../src/pipeline/merge/index.js";
import type { MergeCapabilities, MergeConfig } from "../../../src/pipeline/merge/index.js";
import type { AnyPredicate } from "../../../src/pipeline/gate/evaluate.js";
import { UNIVERSAL_PREDICATES } from "../../../src/pipeline/gate/index.js";
import type { MergeOrder } from "../../../src/pipeline/ordering/turn.js";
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

/** A branch without rules where nobody knows whether Hail may push, as read in shadow mode. */
export const PUSH_LEFT_OPEN: HostRules = {
  ...{ state: "read", sources: [], hidden: null, lastPusher: null, unsigned: null },
  pushUnknown: "leave-open",
};

/** The handler harness with the stage handlers registered on the stage bundle. */
export interface StageHarness extends Harness {
  readonly stage: GateDeps;
  readonly verdicts: MemoryVerdictLog;
  /** The reviewer chain `deps.externalReview` returns; null: none configured. */
  setup: ExternalReviewSetup | null;
  /** What the fact sources answer; a test changes a field to change the fact. */
  world: {
    checks: ChecksInput["verdict"];
    /** The code host's rules about the merge, as the checks source reports them. */
    hostRules: HostRules;
    /** The stable reason of the checks verdict; null: none. */
    checksReason: string | null;
    /** The commit the checks verdict names; null: the pull request's head. */
    checksHead: string | null;
    secrets: ScanInput["outcome"];
    vulnerabilities: ScanInput["outcome"];
    budgetStopped: boolean;
    killSwitch: boolean;
    /** The branches the operator listed besides the default one. */
    baseBranches: readonly string[];
  };
  /** The repository's gate settings, merge policy, capabilities and predicate list. */
  gateConfig: GateConfig;
  mergeConfig: MergeConfig;
  capabilities: MergeCapabilities;
  /** How overlapping pull requests take turns. Undefined: not at all. */
  order: MergeOrder | undefined;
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
  /** What a scan job finds. `world` holds what is stored, which is all the gate reads. */
  scanFinds: { secrets: ScanInput["outcome"]; vulnerabilities: ScanInput["outcome"] };
  /** The scan of the scripts that CI calls: what is stored, and what a scan job finds. Null: no rule asks. */
  scripts: { stored: ScanInput["outcome"]; finds: ScanInput["outcome"]; found?: string[] } | null;
  /** What the scans depend on: another base or an aged result is another one. */
  scanRequest: string | undefined;
  /** The job each scan ran for, in order. */
  scanJobs: Parameters<GateFactSources["runScans"]>[1][];
  /** The commit a scan found when it checked the head out. Null: the pull request's head. */
  scannedHead: string | null;
  /** Names of the logged events, in order. */
  events(): string[];
}

/** Every stage handler, each built from the stage bundle when the job runs. */
function lazy(stage: () => GateDeps): Partial<Record<JobKind, HandlerFactory>> {
  return {
    "run.external-review": () => externalReviewHandler(stage()),
    "run.external-agent": () => externalAgentHandler(stage()),
    "run.scan": () => scanHandler(stage()),
    "run.merge": followOff(() => gateHandler(stage(), mergeHandler(stage()))),
    "run.review-check": () => reviewCheckHandler(stage()),
  };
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
      checksReason: null,
      hostRules: NO_HOST_RULES,
      checksHead: null,
      secrets: "clean",
      vulnerabilities: "clean",
      budgetStopped: false,
      killSwitch: false,
      baseBranches: [],
    },
    gateConfig: { ...DEFAULT_GATE_CONFIG, internalReview: "off", allowUnreviewed: true },
    mergeConfig: CONFIG,
    capabilities: CAPS,
    order: undefined,
    predicates: UNIVERSAL_PREDICATES,
    composeRules: null,
    ruleFacts: [],
    advisories: () => [],
    template: (notice) => notice,
    reviewsByAgents: [],
    scanFinds: { secrets: "clean", vulnerabilities: "clean" },
    scripts: null,
    scanRequest: "base-1",
    scanJobs: [],
    scannedHead: null,
    events: () => base.log.events.map((entry) => entry.name),
    stage: undefined as unknown as GateDeps,
  };
  const harness: StageHarness = Object.assign(base, added);
  const scansOf = (
    head: string,
    secrets: ScanInput["outcome"],
    vulnerabilities: ScanInput["outcome"],
    scripts: ScanInput["outcome"] | undefined,
  ) => ({
    secrets: { head, outcome: secrets },
    vulnerabilities: { head, outcome: vulnerabilities },
    ...(scripts === undefined
      ? {}
      : { scripts: { head, outcome: scripts, found: harness.scripts?.found ?? [] } }),
    ...(harness.scanRequest === undefined ? {} : { request: harness.scanRequest }),
  });
  const facts: GateFactSources = {
    checks: (pr) =>
      Promise.resolve({
        head: harness.world.checksHead ?? pr.headSha,
        verdict: harness.world.checks,
        hostRules: harness.world.hostRules,
        ...(harness.world.checksReason === null ? {} : { reason: harness.world.checksReason }),
      }),
    scans: (pr) => {
      const { secrets, vulnerabilities } = harness.world;
      return Promise.resolve(
        scansOf(pr.headSha, secrets, vulnerabilities, harness.scripts?.stored),
      );
    },
    runScans: (pr, job) => {
      harness.scanJobs.push(job);
      const { world, scanFinds } = harness;
      for (const scan of ["secrets", "vulnerabilities"] as const) {
        const found = scanFinds[scan];
        if (world[scan] === "pending" && (found === "clean" || found === "blocked")) {
          world[scan] = found;
        }
      }
      const { scripts } = harness;
      if (scripts !== null && ["clean", "blocked"].includes(scripts.finds)) {
        scripts.stored = scripts.finds;
      }
      const head = harness.scannedHead ?? pr.headSha;
      const { secrets, vulnerabilities } = scanFinds;
      return Promise.resolve(scansOf(head, secrets, vulnerabilities, scripts?.finds));
    },
    budget: () => Promise.resolve({ stopped: harness.world.budgetStopped, statuses: [] }),
    body: () =>
      Promise.resolve({ trusted: true, lastEditor: "alice", specLines: [], requiredEvidence: [] }),
    needsUpToDate: () => needsUpToDate(harness.mergeConfig),
    baseBranches: () => harness.world.baseBranches,
    trustedIds: () => ["u-alice", "u-mona"],
    bots: () => ({ ids: ["u-bot"], logins: [] }),
    killSwitch: () => Promise.resolve(harness.world.killSwitch),
  };
  const stage: GateDeps = {
    ...base.deps,
    verdicts,
    mergeLine: base.mergeLine,
    externalReview: () => harness.setup,
    gateFor: (_repo, rules) => {
      harness.ruleFacts.push(rules);
      const composed = harness.composeRules?.(rules);
      const predicates = composed?.predicates ?? harness.predicates;
      return {
        gate: gateForMerge(harness.mergeConfig, harness.gateConfig, predicates),
        merge: harness.mergeConfig,
        capabilities: harness.capabilities,
        ...(harness.order === undefined ? {} : { order: harness.order }),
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

import type { HailConfig } from "../../config/types.js";
import { createAdvisoryLock } from "../../core/advisoryLock.js";
import { createBreakerStore } from "../../core/breakerStore.js";
import type { Db, SqlParam } from "../../core/db.js";
import type { WriteFence } from "../../core/ownershipFence.js";
import { PgResourceStore } from "../../core/resourcesPg.js";
import type { EffectLedger, JobNeed, Logger } from "../../core/types.js";
import type { ForgeRegistry } from "../../forge/types.js";
import type { HandlerDeps } from "../../pipeline/handlers/deps.js";
import type { AgentStepPorts } from "../../pipeline/handlers/ports.js";
import type { StateStores } from "../../pipeline/stores/index.js";
import type { SecretValueRegistry } from "../../secrets/index.js";
import { parseDuration } from "../../util/duration.js";
import { commitIdentity, composeAgentStep } from "./agentStep.js";
import type { AgentStepInput } from "./agentStep.js";
import { composeLoopGovernor } from "./governor.js";
import { RunnerConfigError } from "./runners.js";
import { ComposeError } from "./runtime.js";
import type { HostRuntime } from "./runtime.js";
import { unavailableAgentStep } from "./unavailableAgentStep.js";

/** What the composition root hands to {@link composeSteps}. */
export interface StepsInput {
  readonly config: HailConfig;
  readonly runtime: HostRuntime;
  readonly capabilities: ReadonlySet<JobNeed>;
  /** Relative adapter files resolve against this directory. */
  readonly configDir: string;
  readonly forges: ForgeRegistry;
  readonly db: Db;
  readonly log: Logger;
  readonly metrics: AgentStepInput["metrics"];
  readonly protect: (value: string) => void;
  readonly secrets: Pick<SecretValueRegistry, "spans" | "scrub">;
  readonly state: StateStores;
  /** The handlers' effect ledger. */
  readonly effects: EffectLedger;
  readonly fence: WriteFence;
  /** For a worker with a time limit: whether one more fix round still fits. */
  readonly anotherFixRoundFits?: () => boolean;
  /** The configuration as the file says now. Absent: `config`. */
  readonly configNow?: () => HailConfig;
}

/** What needs the loop's bounds and, on a worker that takes agent jobs, a workspace. */
export interface ComposedSteps {
  readonly agentStep: AgentStepPorts;
  readonly loopGovernor: HandlerDeps["loopGovernor"];
}

/**
 * The agent step this worker can run, and the loop governor every round asks.
 *
 * Invariants:
 * - A worker that does not take agent jobs gets the stand-in, which refuses:
 *   it builds no agent, reads no adapter file and touches no workspace. Its
 *   governor reads stored sizes and starts no process.
 * - A worker that does take them starts only when every configured agent can
 *   be run as configured. The message names the agent and the setting.
 * - Measuring a change and checking it out for a job use one object cache
 *   under one lock, so the job finds what measuring fetched.
 *
 * @throws {ComposeError} when an agent or the workspace is not usable.
 */
export async function composeSteps(input: StepsInput): Promise<ComposedSteps> {
  const { config, runtime, db, state, forges, log, effects } = input;
  const { clock, hostname, env } = runtime;
  const bounds = { ...{ config, forges, db, effects, clock, log }, stores: state };
  if (!input.capabilities.has("agent")) {
    return {
      agentStep: unavailableAgentStep(
        hostname,
        state,
        createBreakerStore(db, () => clock.now()),
      ),
      loopGovernor: await composeLoopGovernor(bounds),
    };
  }
  const { root: workRoot, host_root: hostRoot, cache, ttl } = config.workspace;
  if (workRoot === undefined || hostRoot === undefined) {
    throw new ComposeError(
      "a worker that takes agent jobs needs workspace.root and workspace.host_root: two " +
        "existing, separate directories",
    );
  }
  const tracker = new PgResourceStore({
    query: (text, values) => db.query(text, values as readonly SqlParam[]),
  });
  const shared = {
    lock: createAdvisoryLock(db),
    // Always fetched again: a job must see the head as the remote has it now.
    cache: { enabled: cache.enabled, maxAgeMs: 0, ttlMs: parseDuration(ttl) },
  };
  try {
    const { anotherFixRoundFits } = input;
    const agentStep = await composeAgentStep({
      ...{ config, db, stores: state, workRoot, hostRoot, tracker, shared, forges },
      ...{ configDir: input.configDir, files: runtime.files, fence: input.fence },
      ...{ log, metrics: input.metrics, protect: input.protect, clock, hostname, env },
      registry: input.secrets,
      platform: runtime.platform,
      ...(input.configNow === undefined ? {} : { configNow: input.configNow }),
    });
    return {
      agentStep:
        anotherFixRoundFits === undefined ? agentStep : { ...agentStep, anotherFixRoundFits },
      loopGovernor: await composeLoopGovernor({
        ...bounds,
        measuring: {
          ...{ tracker, hostname, hostEnv: env, workRoot, hostRoot, shared },
          identity: commitIdentity(config),
        },
      }),
    };
  } catch (error) {
    if (error instanceof RunnerConfigError) throw new ComposeError(error.message);
    throw error;
  }
}

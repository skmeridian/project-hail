import type { HailConfig } from "../../config/types.js";
import type { Db, SqlParam } from "../../core/db.js";
import type { WriteFence } from "../../core/ownershipFence.js";
import { PgResourceStore } from "../../core/resourcesPg.js";
import type { JobNeed, Logger } from "../../core/types.js";
import type { ForgeRegistry } from "../../forge/types.js";
import type { AgentStepPorts } from "../../pipeline/handlers/ports.js";
import type { StateStores } from "../../pipeline/stores/index.js";
import type { SecretValueRegistry } from "../../secrets/index.js";
import { composeAgentStep } from "./agentStep.js";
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
  readonly protect: (value: string) => void;
  readonly secrets: Pick<SecretValueRegistry, "spans">;
  readonly state: StateStores;
  readonly fence: WriteFence;
}

/**
 * The agent step this worker can run.
 *
 * Invariants:
 * - A worker that does not take agent jobs gets the stand-in, which refuses:
 *   it builds no agent, reads no adapter file and touches no workspace.
 * - A worker that does take them starts only when every configured agent can
 *   be run as configured. The message names the agent and the setting.
 *
 * @throws {ComposeError} when an agent or the workspace is not usable.
 */
export async function composeSteps(input: StepsInput): Promise<AgentStepPorts> {
  const { config, runtime, db, state } = input;
  if (!input.capabilities.has("agent")) return unavailableAgentStep(runtime.hostname, state);
  const { root, host_root: hostRoot } = config.workspace;
  if (root === undefined || hostRoot === undefined) {
    throw new ComposeError(
      "a worker that takes agent jobs needs workspace.root and workspace.host_root: two " +
        "existing, separate directories",
    );
  }
  try {
    return await composeAgentStep({
      ...{ config, db, stores: state, workRoot: root, hostRoot },
      ...{ configDir: input.configDir, files: runtime.files, forges: input.forges },
      ...{ fence: input.fence, log: input.log, protect: input.protect },
      registry: input.secrets,
      ...{ clock: runtime.clock, hostname: runtime.hostname, env: runtime.env },
      platform: runtime.platform,
      tracker: new PgResourceStore({
        query: (text, values) => db.query(text, values as readonly SqlParam[]),
      }),
    });
  } catch (error) {
    if (error instanceof RunnerConfigError) throw new ComposeError(error.message);
    throw error;
  }
}

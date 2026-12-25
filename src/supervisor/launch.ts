import type { Clock, Logger } from "../core/types.js";
import type { ProcessHost, SpawnSpec } from "../runners/types.js";
import { GENERATION_ENV } from "./claimGate.js";
import type { HealthProbe } from "./probe.js";
import type { GenerationRecord, GenerationStore } from "./store.js";
import type { ReloadTrigger } from "./triggers.js";

/**
 * Builds the spawn spec for a generation's worker process. The spec must not
 * carry a time limit or an abort signal: a worker lives until it drains.
 */
export type WorkerLauncher = (generation: GenerationRecord) => SpawnSpec;

/**
 * The usual launcher: a fixed command line plus the generation id in the
 * child's environment, which is how the worker knows it is supervised and
 * which row to follow. Limits, abort signal and stdin are not accepted, so a
 * worker cannot be given a deadline that would cut off a running agent.
 */
export function launchWith(
  base: Pick<SpawnSpec, "command" | "args" | "cwd" | "env">,
): WorkerLauncher {
  return (generation) => ({
    command: base.command,
    args: base.args,
    cwd: base.cwd,
    env: { ...base.env, [GENERATION_ENV]: generation.id },
  });
}

/** Something the operator should know about, beyond the log. */
export interface OperatorNotice {
  /**
   * - `generation-rejected`: a new generation failed to start or failed its probe.
   * - `drain-overdue`: a generation has been draining past the drain deadline.
   */
  readonly kind: "generation-rejected" | "drain-overdue";
  readonly supervisor: string;
  readonly generationId: string;
  readonly version: string;
  /** Why, in words safe to show; never a secret or a raw error. */
  readonly reason: string;
  /** The generation that keeps working, or null when none is live. */
  readonly liveGenerationId: string | null;
}

/**
 * Delivers operator notices (a chat webhook, an e-mail gateway, a pager). The
 * supervisor calls it exactly once per rejected generation and once per
 * generation whose drain passed its deadline; a delivery failure is logged
 * and never affects what the supervisor does.
 */
export interface OperatorNotifier {
  notify(notice: OperatorNotice): Promise<void>;
}

/** A notifier for installations that rely on the log event alone. */
export const noNotifier: OperatorNotifier = {
  notify: () => Promise.resolve(),
};

/** Settings of one supervisor. */
export interface SupervisorOptions {
  /** Name of this supervisor; generations and reload requests are addressed by it. */
  readonly supervisor: string;
  /** This host's name, recorded on each generation. */
  readonly host: string;
  /** How often to look for exits and reload demands. */
  readonly pollMs: number;
  /** First delay before retrying when no generation is live; doubles per failure. */
  readonly restartBaseMs: number;
  /** Upper bound of the retry delay. */
  readonly restartMaxMs: number;
  /**
   * On stop, how long to wait for draining workers before killing them.
   * Undefined waits without limit, which is the only setting under which a
   * supervisor stop can never cut off a running agent.
   */
  readonly stopTimeoutMs?: number;
  /**
   * How long the live generation may go without a heartbeat before the
   * supervisor starts a replacement. Default five minutes. Set it well above
   * the worker's heartbeat interval and any clock difference between this
   * host and the database. A value that is not a positive finite number
   * turns the watch off.
   */
  readonly heartbeatTimeoutMs?: number;
  /**
   * How long a generation may drain before the operator is told, once.
   * Default six hours; set it above the longest agent run you expect. A
   * value that is not a positive finite number turns the deadline off.
   */
  readonly drainDeadlineMs?: number;
  /**
   * True: a worker this supervisor started is also killed when its drain
   * deadline passes. Default false, the only setting under which a drain
   * can never cut off a running agent. An adopted worker is never killed.
   */
  readonly killAfterDrainDeadline?: boolean;
}

/** Everything the supervisor touches, injected. */
export interface SupervisorDeps {
  readonly processes: ProcessHost;
  readonly generations: GenerationStore;
  readonly clock: Clock;
  readonly log: Logger;
  readonly probe: HealthProbe;
  readonly triggers: readonly ReloadTrigger[];
  readonly notifier: OperatorNotifier;
  readonly launcher: WorkerLauncher;
  /** The version of the build a new generation would run. */
  readonly version: () => Promise<string>;
  /** Receives each line a worker prints, so the supervisor can pass worker logs through. */
  readonly output?: (line: string, stream: "stdout" | "stderr", generationId: string) => void;
}

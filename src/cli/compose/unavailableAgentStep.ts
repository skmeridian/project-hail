import type { AgentStepPorts } from "../../pipeline/handlers/ports.js";

/** Thrown when something tries to run an agent step on a worker that composes none. */
export class AgentStepUnavailableError extends Error {
  constructor(port: string) {
    super(`agent steps are not composed on this worker (${port})`);
    this.name = "AgentStepUnavailableError";
  }
}

/**
 * Stand-in for the agent-step ports on a worker that takes no agent jobs. The
 * verdict log and the step counters are real.
 *
 * Invariant: no agent runs and no model is called through it, and that is
 * never silent. The settings throw: null would mean "this repository wants no
 * agent" and end the step quietly, while a throw fails it with the one notice
 * every failed step gets.
 */
export function unavailableAgentStep(
  hostName: string,
  stores: Pick<AgentStepPorts, "verdicts" | "steps">,
): AgentStepPorts {
  const refuse = (port: string) => (): Promise<never> =>
    Promise.reject(new AgentStepUnavailableError(port));
  const refuseNow = (port: string) => (): never => {
    throw new AgentStepUnavailableError(port);
  };
  return {
    settingsFor: refuseNow("review settings"),
    fixSettingsFor: refuseNow("fix settings"),
    instructionsFor: refuse("instructions"),
    ...stores,
    budget: { reserve: refuse("budget"), settle: refuse("budget"), release: refuse("budget") },
    breakers: { listOpen: refuse("breakers"), open: refuse("breakers"), close: refuse("breakers") },
    runners: { get: () => undefined, ids: () => [] },
    runnerAuth: refuseNow("runner credentials"),
    onExhaustion: refuse("exhaustion"),
    runs: { start: refuse("runs"), finish: refuse("runs") },
    agents: { run: refuse("agents") },
    checkouts: { acquire: refuse("checkouts") },
    unpushedCheckouts: { acquire: refuse("checkouts"), acquireFix: refuse("checkouts") },
    fixCheckouts: { acquire: refuse("checkouts") },
    sync: {
      settingsFor: refuseNow("sync settings"),
      acquire: refuse("checkouts"),
      tries: {
        started: refuse("conflict tries"),
        settled: refuse("conflict tries"),
        returned: refuse("conflict tries"),
      },
    },
    hostName,
    newNonce: refuseNow("nonce"),
  };
}

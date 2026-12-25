import type { AgentStepPorts } from "../../pipeline/handlers/ports.js";

/** Thrown when something tries to run an agent step in a build that composes none. */
export class AgentStepUnavailableError extends Error {
  constructor(port: string) {
    super(`agent steps are not composed in this build (${port})`);
    this.name = "AgentStepUnavailableError";
  }
}

/**
 * Stand-in for the agent-step ports until runners, checkouts and budgets are
 * composed. The verdict log and the step counters are real.
 *
 * Invariant: no agent runs and no model is called through it. The settings
 * answer null, which the ports define as "nothing is run"; no runner exists;
 * and every port that would do or record work rejects, so a handler that
 * ignored the null fails instead of going on without its budget.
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
    settingsFor: () => null,
    fixSettingsFor: () => null,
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
    fixCheckouts: { acquire: refuse("checkouts") },
    hostName,
    newNonce: refuseNow("nonce"),
  };
}

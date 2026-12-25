import type { AgentStepPorts } from "../../pipeline/handlers/ports.js";

/** Thrown when something tries to run an agent step in a build that composes none. */
export class AgentStepUnavailableError extends Error {
  constructor(port: string) {
    super(`agent steps are not composed in this build (${port})`);
    this.name = "AgentStepUnavailableError";
  }
}

/**
 * Stand-in for the agent-step ports until runners, checkouts, budgets and
 * the verdict log are composed.
 *
 * Invariant: no agent runs and no model is called through it. The settings
 * answer null, which the ports define as "nothing is run"; no runner exists;
 * and every port that would do or record work rejects, so a handler that
 * ignored the null fails instead of going on without its budget or its log.
 */
export function unavailableAgentStep(hostName: string): AgentStepPorts {
  const refuse = (port: string) => (): Promise<never> =>
    Promise.reject(new AgentStepUnavailableError(port));
  const refuseNow = (port: string) => (): never => {
    throw new AgentStepUnavailableError(port);
  };
  return {
    settingsFor: () => null,
    fixSettingsFor: () => null,
    instructionsFor: refuse("instructions"),
    steps: { read: refuse("steps"), spend: refuse("steps"), byHead: refuse("steps") },
    verdicts: {
      record: refuse("verdicts"),
      atHead: refuse("verdicts"),
      latest: refuse("verdicts"),
      history: refuse("verdicts"),
    },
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

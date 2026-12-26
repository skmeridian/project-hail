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
 * verdict log, the step counters and the reading of pauses are real.
 *
 * Invariant: no agent runs and no model is called through it, and that is
 * never silent. The settings throw: null would mean "this repository wants no
 * agent" and end the step quietly, while a throw fails it with the one notice
 * every failed step gets.
 */
export function unavailableAgentStep(
  hostName: string,
  stores: Pick<AgentStepPorts, "verdicts" | "steps">,
  pauses: Pick<AgentStepPorts["breakers"], "listOpen">,
): AgentStepPorts {
  const refuse = (port: string) => (): Promise<never> =>
    Promise.reject(new AgentStepUnavailableError(port));
  const refuseNow = (port: string) => (): never => {
    throw new AgentStepUnavailableError(port);
  };
  return {
    settingsFor: refuseNow("review settings"),
    fixSettingsFor: refuseNow("fix settings"),
    fixUnsupported: refuseNow("fix settings"),
    instructionsFor: refuse("instructions"),
    ...stores,
    budget: { reserve: refuse("budget"), settle: refuse("budget"), release: refuse("budget") },
    breakers: {
      listOpen: (now, subject) => pauses.listOpen(now, subject),
      ...{ open: refuse("breakers"), close: refuse("breakers") },
    },
    runners: { get: () => undefined, ids: () => [] },
    runnerAuth: refuseNow("runner credentials"),
    accountOf: refuseNow("accounts"),
    leftCheckouts: refuse("checkouts"),
    readingLook: refuseNow("agents"),
    onExhaustion: refuse("exhaustion"),
    runs: { start: refuse("runs"), startWithin: refuse("runs"), finish: refuse("runs") },
    agents: { run: refuse("agents") },
    checkouts: { acquire: refuse("checkouts") },
    unpushedCheckouts: { acquire: refuse("checkouts"), acquireFix: refuse("checkouts") },
    fixCheckouts: { acquire: refuse("checkouts") },
    sync: { settingsFor: refuseNow("sync settings"), acquire: refuse("checkouts") },
    conflicts: {
      resolverFor: refuseNow("resolver settings"),
      tries: {
        list: refuse("conflict tries"),
        started: refuse("conflict tries"),
        settled: refuse("conflict tries"),
        returned: refuse("conflict tries"),
      },
      acquire: refuse("checkouts"),
    },
    hostName,
    transcriptFor: refuseNow("agent run logs"),
    newNonce: refuseNow("nonce"),
  };
}

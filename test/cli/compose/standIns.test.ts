import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  AgentStepUnavailableError,
  unavailableAgentStep,
} from "../../../src/cli/compose/unavailableAgentStep.js";
import { MemorySteps, MemoryVerdictLog } from "../../pipeline/handlers/agentFakes.js";

describe("unavailableAgentStep", () => {
  it("has no runner and refuses work, starting with the settings, so no step ends quietly", async () => {
    const ports = unavailableAgentStep("host-a", {
      verdicts: new MemoryVerdictLog(() => new Date(0)),
      steps: new MemorySteps(),
    });
    const repo = { forgeId: "main", slug: "octo-org/widgets" };
    assert.throws(() => ports.settingsFor(repo), AgentStepUnavailableError);
    assert.throws(() => ports.fixSettingsFor(repo), AgentStepUnavailableError);
    assert.deepEqual(ports.runners.ids(), []);
    await assert.rejects(ports.breakers.listOpen(new Date(0)), AgentStepUnavailableError);
    assert.throws(() => ports.newNonce(), AgentStepUnavailableError);
  });
});

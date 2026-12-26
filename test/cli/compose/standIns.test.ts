import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  AgentStepUnavailableError,
  unavailableAgentStep,
} from "../../../src/cli/compose/unavailableAgentStep.js";
import { MemorySteps, MemoryVerdictLog } from "../../pipeline/handlers/agentFakes.js";

describe("unavailableAgentStep", () => {
  it("has no runner and refuses work, starting with the settings, so no step ends quietly", async () => {
    const stores = {
      verdicts: new MemoryVerdictLog(() => new Date(0)),
      steps: new MemorySteps(),
    };
    const ports = unavailableAgentStep("host-a", stores, { listOpen: () => Promise.resolve([]) });
    const repo = { forgeId: "main", slug: "octo-org/widgets" };
    assert.throws(() => ports.settingsFor(repo), AgentStepUnavailableError);
    assert.throws(() => ports.fixSettingsFor(repo), AgentStepUnavailableError);
    assert.deepEqual(ports.runners.ids(), []);
    assert.deepEqual(await ports.breakers.listOpen(new Date(0)), []);
    await assert.rejects(ports.breakers.close("global", "", "test"), AgentStepUnavailableError);
    assert.throws(() => ports.newNonce(), AgentStepUnavailableError);
  });
});

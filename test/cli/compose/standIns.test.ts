import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  AgentStepUnavailableError,
  unavailableAgentStep,
} from "../../../src/cli/compose/unavailableAgentStep.js";
import {
  LoopGovernorUnavailableError,
  unavailableGovernor,
} from "../../../src/cli/compose/unavailableGovernor.js";
import { MemorySteps, MemoryVerdictLog } from "../../pipeline/handlers/agentFakes.js";

const THREAD = "octo-org/widgets#7";

describe("unavailableGovernor", () => {
  it("lets no round start", async () => {
    for (const step of ["review", "fix", "external"] as const) {
      await assert.rejects(
        unavailableGovernor({ threadKey: THREAD, headSha: "a".repeat(40), step }),
        LoopGovernorUnavailableError,
      );
    }
  });
});

describe("unavailableAgentStep", () => {
  it("has no settings and no runner, and refuses work", async () => {
    const ports = unavailableAgentStep("host-a", {
      verdicts: new MemoryVerdictLog(() => new Date(0)),
      steps: new MemorySteps(),
    });
    const repo = { forgeId: "main", slug: "octo-org/widgets" };
    assert.equal(ports.settingsFor(repo), null);
    assert.equal(ports.fixSettingsFor(repo), null);
    assert.deepEqual(ports.runners.ids(), []);
    await assert.rejects(ports.breakers.listOpen(new Date(0)), AgentStepUnavailableError);
    assert.throws(() => ports.newNonce(), AgentStepUnavailableError);
  });
});

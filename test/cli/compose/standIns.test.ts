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
import {
  MergeStepUnavailableError,
  unavailableMergeStep,
} from "../../../src/cli/compose/unavailableMergeStep.js";
import { unreadable } from "../../../src/pipeline/types/snapshot.js";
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

describe("unavailableMergeStep", () => {
  it("offers no reviewer and no gate, so nothing can pass and no step ends quietly", () => {
    const ports = unavailableMergeStep();
    const repo = { forgeId: "main", slug: "octo-org/widgets" };
    const unread = unreadable("unreadable", "not read");
    const rules = { head: "a".repeat(40), files: unread, commits: unread, waivers: unread };
    assert.throws(() => ports.externalReview(repo), MergeStepUnavailableError);
    assert.throws(() => ports.gateFor(repo, rules), MergeStepUnavailableError);
  });
});

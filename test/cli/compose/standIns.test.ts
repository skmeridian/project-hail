import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { interimGovernor } from "../../../src/cli/compose/interimGovernor.js";
import {
  AgentStepUnavailableError,
  unavailableAgentStep,
} from "../../../src/cli/compose/unavailableAgentStep.js";
import { parseConfig } from "../../../src/config/parse.js";
import type { Thread } from "../../../src/core/types.js";
import { minimal } from "../../config/fixtures.js";
import { MemorySteps, MemoryVerdictLog } from "../../pipeline/handlers/agentFakes.js";

const config = parseConfig(
  minimal({ repos: { "octo-org/widgets": { review: { max_rounds: 2 } } } }),
);
const THREAD = "octo-org/widgets#7";

function governor(get: (threadKey: string) => Promise<Thread | null>) {
  return interimGovernor({ config, threads: { get }, defaultForgeId: config.default_forge });
}
const atCycle = (cycle: number): Promise<Thread> =>
  Promise.resolve({
    threadKey: THREAD,
    repo: "octo-org/widgets",
    pr: 7,
    cycle,
    phase: "idle",
    headSha: null,
    updatedAt: new Date(0),
  });

describe("interimGovernor", () => {
  it("counts rounds from the thread store, not from the caller", async () => {
    assert.deepEqual(await governor(() => atCycle(1))({ threadKey: THREAD }), {
      action: "continue",
    });
    // A counter the caller sends along changes nothing.
    const asked = { threadKey: THREAD, cycle: 0 };
    const verdict = await governor(() => atCycle(2))(asked);
    assert.equal(verdict.action, "stop");
  });

  it("lets the first round of a new thread start", async () => {
    const verdict = await governor(() => Promise.resolve(null))({ threadKey: THREAD });
    assert.equal(verdict.action, "continue");
  });

  it("starts nothing for an unlisted repository or an unreadable store", async () => {
    const none = governor(() => Promise.resolve(null));
    assert.equal((await none({ threadKey: "octo-org/other#1" })).action, "stop");
    assert.equal((await none({ threadKey: "not a thread" })).action, "stop");
    const broken = governor(() => Promise.reject(new Error("unreadable")));
    await assert.rejects(broken({ threadKey: THREAD }), /unreadable/u);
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

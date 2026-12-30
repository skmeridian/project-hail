// A worker without agents, put together as `hail worker` does it, and a pull request that Hail built.
import assert from "node:assert/strict";
import { it } from "node:test";

import { fixedConfig } from "../../../src/cli/compose/configNow.js";
import { composeHandlerDeps } from "../../../src/cli/compose/handlerDeps.js";
import { JobModes } from "../../../src/cli/compose/jobModes.js";
import { unavailableAgentStep } from "../../../src/cli/compose/unavailableAgentStep.js";
import { parseConfig } from "../../../src/config/parse.js";
import { canRun } from "../../../src/core/types.js";
import { readBuildOpen } from "../../../src/pipeline/handlers/buildOpen.js";
import { minimal } from "../../config/fixtures.js";
import { MemoryBuildItemStore } from "../../fakes/memoryBuildItems.js";
import { MemoryLogger } from "../../fakes/logger.js";
import { createHarness } from "../../pipeline/handlers/harness.js";

const BRANCH = "hail/issue-12";

async function shortWorker() {
  const config = parseConfig(minimal());
  const own = config.forges["main"]?.bot_id ?? "";
  const { deps, host } = createHarness({ host: { forgeId: "main" } });
  const pr = host.addPr({
    ...{ slug: "octo-org/widgets", number: 31, headBranch: BRANCH },
    ...{ headSha: "c".repeat(40), author: { id: own, login: "hail", isBot: true } },
  });
  const repoId = (await host.repo.stableId?.(pr.ref.repo)) ?? "";
  const key = { forge: "main", repoId, repo: "octo-org/widgets", issue: 12 };
  const builds = new MemoryBuildItemStore();
  await builds.insert({
    ...key,
    state: "opening",
    reason: "build-opening",
    branch: BRANCH,
    marker: "m",
    optedBy: "1001",
  });
  const row = await builds.get(key);
  const facts = { summary: "Made it.", leftOut: [], rules: [], tests: [], proof: null };
  const holds = [{ kind: "not-proven", text: "No test shows it." }];
  await builds.compareAndSet(key, "opening", row?.revision ?? 0, "open", {
    ...{ reason: "build-open", pullNumber: 31, pullState: "open" },
    resultFacts: { ...facts, holds },
  });
  const composed = composeHandlerDeps({
    config,
    modes: new JobModes(config, fixedConfig(config), new MemoryLogger()),
    forges: deps.forges,
    stores: { ...deps, builds },
    ownership: { owner: () => Promise.resolve(null) },
    identities: { leaseKeyOf: () => "https://forge.example#id:101" },
    instanceId: "hail-a",
    clock: deps.clock,
    log: deps.log,
    metrics: deps.metrics,
    loopGovernor: (state) => deps.loopGovernor(state),
    agentStep: unavailableAgentStep("host-a", deps.agentStep, deps.agentStep.breakers),
    mergeStep: deps.mergeStep,
  });
  return { composed, host, pr };
}

it("knows a pull request that Hail built, and what its build left open", async () => {
  const { composed, host, pr } = await shortWorker();
  assert.equal(composed.agentStep.planning, undefined);
  const consent = await composed.readConsent(pr.ref);
  assert.equal(consent.ownBuild, true);
  const pull = await host.prs.get(pr.ref);
  const open = await readBuildOpen(composed, { host, repo: pr.ref.repo }, pull);
  assert.deepEqual(open, ["not-proven"]);
});

it("takes no look at an issue: planning and building need an agent", () => {
  assert.equal(canRun("run.build-look", new Set()), false);
  assert.equal(canRun("run.build-look", new Set(["workspace", "agent"])), true);
});

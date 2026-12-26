// The command words an operator configures are the ones the handlers listen for.
import assert from "node:assert/strict";
import { it } from "node:test";

import { fixedConfig } from "../../../src/cli/compose/configNow.js";
import { composeHandlerDeps } from "../../../src/cli/compose/handlerDeps.js";
import { JobModes } from "../../../src/cli/compose/jobModes.js";
import { parseConfig } from "../../../src/config/parse.js";
import { minimal } from "../../config/fixtures.js";
import { MemoryLogger } from "../../fakes/logger.js";
import { createHarness } from "../../pipeline/handlers/harness.js";

it("listens for every configured command word", () => {
  const base = minimal();
  const words = {
    ...{ fix: "own:fix", review: "own:review", retry: "own:retry" },
    ...{ extend: "own:extend", approve: "own:approve", unhold: "own:unhold" },
    clear_review: "own:clear",
  };
  const config = parseConfig({
    ...base,
    defaults: { ...(base["defaults"] as object), commands: { ...words, hold: "own:hold-merge" } },
    repos: { "octo-org/widgets": {} },
  });
  const { deps } = createHarness({ host: { forgeId: "main" } });
  const composed = composeHandlerDeps({
    config,
    modes: new JobModes(config, fixedConfig(config), new MemoryLogger()),
    forges: deps.forges,
    stores: deps,
    ownership: { owner: () => Promise.resolve(null) },
    identities: { leaseKeyOf: () => "https://forge.example#id:101" },
    instanceId: "hail-a",
    clock: deps.clock,
    log: { event: () => undefined, child: () => assert.fail("not used") },
    metrics: deps.metrics,
    loopGovernor: (state) => deps.loopGovernor(state),
    agentStep: deps.agentStep,
    mergeStep: deps.mergeStep,
  });
  const settings = composed.settingsFor({ forgeId: "main", slug: "octo-org/widgets" });
  assert.ok(settings !== null);
  // `bot:hold` always holds a pull request, beside the configured word. `on` and `off` belong to `consent`.
  const { hold, on, off, ...configured } = settings.tags;
  assert.deepEqual([hold, on, off], ["bot:hold", "bot:on", "bot:off"]);
  const { clear_review: clearReview, ...same } = words;
  assert.deepEqual(configured, { ...same, clearReview });
  assert.equal(settings.holdMarker, "own:hold-merge");
});

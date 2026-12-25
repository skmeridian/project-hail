// The names an operator configures reach the handlers that post notices.
import assert from "node:assert/strict";
import { it } from "node:test";

import { composeHandlerDeps } from "../../../src/cli/compose/handlerDeps.js";
import { parseConfig } from "../../../src/config/parse.js";
import { minimal } from "../../config/fixtures.js";
import { createHarness } from "../../pipeline/handlers/harness.js";

it("hands each repository's own mentions to the handlers", () => {
  const base = minimal();
  const config = parseConfig({
    ...base,
    defaults: { ...(base["defaults"] as object), mentions: { people: ["alice"] } },
    repos: { "octo-org/widgets": {}, "octo-org/gadgets": { mentions: { people: [] } } },
  });
  const { deps } = createHarness({ host: { forgeId: "main" } });
  const composed = composeHandlerDeps({
    config,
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
  const of = (slug: string) => composed.settingsFor({ forgeId: "main", slug })?.mentions;
  assert.deepEqual(of("octo-org/widgets"), { people: ["alice"], teams: [] });
  assert.deepEqual(of("octo-org/gadgets"), { people: [], teams: [] });
});

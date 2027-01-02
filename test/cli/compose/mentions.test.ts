// What an operator configures about people reaches the handlers.
import assert from "node:assert/strict";
import { it } from "node:test";

import { fixedConfig } from "../../../src/cli/compose/configNow.js";
import { composeHandlerDeps } from "../../../src/cli/compose/handlerDeps.js";
import { JobModes } from "../../../src/cli/compose/jobModes.js";
import { parseConfig } from "../../../src/config/parse.js";
import type { HailConfig } from "../../../src/config/types.js";
import type { HandlerDeps } from "../../../src/pipeline/handlers/deps.js";
import { minimal } from "../../config/fixtures.js";
import { MemoryLogger } from "../../fakes/logger.js";
import { createHarness } from "../../pipeline/handlers/harness.js";

const WIDGETS = { forgeId: "main", slug: "octo-org/widgets" };

function compose(config: HailConfig): HandlerDeps {
  const { deps } = createHarness({ host: { forgeId: "main" } });
  return composeHandlerDeps({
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
}

it("hands each repository's own mentions to the handlers", () => {
  const base = minimal();
  const config = parseConfig({
    ...base,
    defaults: { ...(base["defaults"] as object), mentions: { people: ["alice"] } },
    repos: { "octo-org/widgets": {}, "octo-org/gadgets": { mentions: { people: [] } } },
  });
  const composed = compose(config);
  const of = (slug: string) => composed.settingsFor({ forgeId: "main", slug })?.mentions;
  assert.deepEqual(of("octo-org/widgets"), { people: ["alice"], teams: [] });
  assert.deepEqual(of("octo-org/gadgets"), { people: [], teams: [] });
});

it("lets no other bot opt a pull request in, even from the account of a maintainer", () => {
  const base = minimal();
  const main = (base["forges"] as Record<string, object>)["main"];
  const config = parseConfig({
    ...base,
    forges: { main: { ...main, foreign_bots: ["1002"] } },
    defaults: { ...(base["defaults"] as object), trust: { maintainers: ["1001", "1002"] } },
  });
  const context = compose(config).settingsFor(WIDGETS)?.consentContext;
  const may = (id: string) => {
    const actor = { id, login: "somebody" };
    return [context?.isTrustedAuthor(actor), context?.mayOptIn?.(actor)];
  };
  assert.deepEqual(may("1001"), [true, true]);
  assert.deepEqual(may("1002"), [false, false]);
});

it("looks for check results at the interval of the polling, and only where no webhook reports them", () => {
  const base = minimal();
  const main = (base["forges"] as Record<string, object>)["main"];
  const look = (more: object) =>
    compose(parseConfig({ ...base, forges: { main: { ...main, ...more } } })).settingsFor(WIDGETS)
      ?.checksLookMs;
  const webhook = { enabled: false };
  assert.equal(look({}), undefined);
  assert.equal(look({ webhook, polling: { enabled: true } }), 300_000);
  assert.equal(look({ webhook, polling: { enabled: true, checks_interval: "10m" } }), 600_000);
  assert.equal(look({ webhook, polling: { enabled: true, checks_interval: "1s" } }), 60_000);
});

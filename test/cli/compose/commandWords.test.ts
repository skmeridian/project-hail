// The command words an operator configures are the ones the handlers listen for.
import assert from "node:assert/strict";
import { it } from "node:test";

import { composeHandlerDeps } from "../../../src/cli/compose/handlerDeps.js";
import { parseConfig } from "../../../src/config/parse.js";
import type { RepoSettings } from "../../../src/pipeline/handlers/deps.js";
import { minimal } from "../../config/fixtures.js";
import { ALICE, MONA, createHarness } from "../../pipeline/handlers/harness.js";

const WORDS = {
  ...{ fix: "own:fix", review: "own:review", retry: "own:retry" },
  ...{ extend: "own:extend", approve: "own:approve", unhold: "own:unhold" },
  clearReview: "own:clear",
};

/** What the handlers get for a repository with these settings beside its command words. */
function settingsOf(defaults: object = {}): RepoSettings {
  const base = minimal();
  const { clearReview: clear_review, ...words } = WORDS;
  const config = parseConfig({
    ...base,
    defaults: {
      ...(base["defaults"] as object),
      commands: { ...words, clear_review, hold: "own:hold-merge" },
      ...defaults,
    },
    repos: { "octo-org/widgets": {} },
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
  const settings = composed.settingsFor({ forgeId: "main", slug: "octo-org/widgets" });
  assert.ok(settings !== null);
  return settings;
}

const BY_COMMAND = { consent: { mode: "command", on: "own:on", off: "own:off" } };

it("listens for every configured command word", () => {
  const { tags, holdMarker } = settingsOf(BY_COMMAND);
  // `bot:hold` always holds a pull request, beside the configured word.
  assert.deepEqual(tags, { ...WORDS, hold: "bot:hold", on: "own:on", off: "own:off" });
  assert.equal(holdMarker, "own:hold-merge");
  const { on, off } = settingsOf().tags;
  assert.deepEqual([on, off], ["bot:on", "bot:off"], "consent by label names no words");
});

it("starts and stops the loop by the configured words of consent, and by no others", async () => {
  const { consent, tags } = settingsOf(BY_COMMAND);
  const h = createHarness({ settings: { consent, tags } });
  const pr = h.host.addPr({ author: ALICE });
  const say = async (body: string): Promise<string[]> => {
    h.clock.advance(60_000);
    const { id } = h.host.addComment({ kind: "pr", ...pr.ref }, MONA, body);
    const { queued } = await h.run(h.jobFor("comment", pr.ref, { commentId: id }, id));
    return queued.map(({ kind }) => kind);
  };
  assert.deepEqual(await say("bot:on"), []);
  assert.deepEqual(await say("own:on"), ["run.internal-review"]);
  assert.deepEqual(await say("bot:off"), ["run.internal-review"]);
  assert.deepEqual(await say("own:off"), []);
});

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

import { toAuthzOptions } from "../../src/cli/compose/access.js";
import { composeHandlerDeps } from "../../src/cli/compose/handlerDeps.js";
import { checkConfig } from "../../src/config/check.js";
import { parseConfig } from "../../src/config/parse.js";
import { configFor } from "../../src/config/resolve.js";
import { createHarness } from "../pipeline/handlers/harness.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = async (...parts: string[]): Promise<string> =>
  (await readFile(path.join(root, ...parts), "utf8")).replace(/\r\n/gu, "\n");

type Tree = Record<string, unknown>;
const isTree = (value: unknown): value is Tree =>
  typeof value === "object" && value !== null && !Array.isArray(value);
/** Puts lines under the keys that are there already, as the page says. */
const under = (base: Tree, added: Tree): Tree => {
  const result = { ...base };
  for (const [key, value] of Object.entries(added)) {
    const known = result[key];
    result[key] = isTree(known) && isTree(value) ? under(known, value) : value;
  }
  return result;
};

const SLUG = "octo-org/widgets";
const OTHER = "5151";

describe("docs/coexistence.md, beside another bot", () => {
  const combined = async (): Promise<Tree> => {
    const page = await read("docs", "coexistence.md");
    const [, section] = page.split("\n## Beside another bot\n");
    const lines = /^```yaml\n([\s\S]*?)^```$/mu.exec(section ?? "")?.[1];
    assert.ok(lines !== undefined, "the section shows its lines");
    const trial: unknown = parse(await read("examples", "try-shadow-mode.yaml"));
    const added: unknown = parse(lines);
    assert.ok(isTree(trial) && isTree(added));
    return under(trial, added);
  };

  it("shows lines that fit into the trial's configuration, without a warning", async () => {
    const check = checkConfig(JSON.stringify(await combined()));
    assert.equal(check.ok, true);
    assert.deepEqual(check.warnings, []);
  });

  it("gives the worker its own label and words, the other bot's account and the reviewer", async () => {
    const config = parseConfig(await combined());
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
    const settings = composed.settingsFor({ forgeId: "main", slug: SLUG });
    assert.ok(settings !== null);
    assert.deepEqual(settings.consent, { mode: "label", label: "hail" });
    const { fix, review, retry, extend, unhold } = settings.tags;
    const words = [fix, review, retry, extend, unhold];
    const own = ["hail:fix", "hail:review", "hail:retry", "hail:extend", "hail:unhold"];
    assert.deepEqual(words, own);
    assert.equal(settings.holdMarker, "hail:hold-merge");
    assert.deepEqual(settings.externalReviewerIds, ["1002"]);
    assert.deepEqual(composed.stages({ forgeId: "main", slug: SLUG }), {
      internal: "required",
      external: "required",
    });

    const repo = configFor(config, SLUG);
    assert.ok(repo !== undefined);
    assert.equal(repo.mode, "shadow", "nobody is asked");
    assert.ok(toAuthzOptions(config, repo).command.sources.botIds.includes(OTHER));
  });
});

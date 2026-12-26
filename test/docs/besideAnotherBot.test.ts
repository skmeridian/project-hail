import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

import { toAuthzOptions } from "../../src/cli/compose/access.js";
import { fixedConfig } from "../../src/cli/compose/configNow.js";
import { composeHandlerDeps } from "../../src/cli/compose/handlerDeps.js";
import { JobModes } from "../../src/cli/compose/jobModes.js";
import { checkConfig } from "../../src/config/check.js";
import { parseConfig } from "../../src/config/parse.js";
import { configFor } from "../../src/config/resolve.js";
import { commands as commandWords } from "../../src/config/schema/policy.js";
import { MemoryLogger } from "../fakes/logger.js";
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
  /** The lines the section shows: the main ones, then the ones for a reviewer that answers in comments. */
  const blocks = async (): Promise<Tree[]> => {
    const page = await read("docs", "coexistence.md");
    const [, rest] = page.split("\n## Beside another bot\n");
    const [section] = (rest ?? "").split("\n## ");
    const found = [...(section ?? "").matchAll(/^```yaml\n([\s\S]*?)^```$/gmu)];
    return found.map(([, lines]) => {
      const block: unknown = parse(lines ?? "");
      assert.ok(isTree(block));
      return block;
    });
  };
  const combined = async (): Promise<Tree> => {
    const [added] = await blocks();
    const trial: unknown = parse(await read("examples", "try-shadow-mode.yaml"));
    assert.ok(added !== undefined && isTree(trial), "the section shows its lines");
    return under(trial, added);
  };

  it("shows lines that fit into the trial's configuration, without a warning", async () => {
    const check = checkConfig(JSON.stringify(await combined()));
    assert.equal(check.ok, true);
    assert.deepEqual(check.warnings, []);
    assert.ok(!check.notes.some(({ message }) => message.includes("default word")));
  });

  it("shows a reviewer that answers in comments, which fits as well and can approve", async () => {
    const [, variant, ...more] = await blocks();
    assert.ok(variant !== undefined && more.length === 0);
    const check = checkConfig(JSON.stringify({ ...(await combined()), ...variant }));
    assert.deepEqual([check.ok, check.warnings], [true, []]);
  });

  it("renames every command word there is, and names every default", async () => {
    const page = await read("docs", "coexistence.md");
    const { commands } = (await combined())["defaults"] as { commands: Tree };
    const usual = Object.entries(commandWords.parse({})).flatMap(([name, word]) =>
      typeof word === "string" ? [{ name, word }] : [],
    );
    assert.deepEqual(Object.keys(commands).sort(), usual.map(({ name }) => name).sort());
    for (const { name, word } of usual) {
      assert.notEqual(commands[name], word);
      assert.ok(page.includes(`\`${word}\``), word);
    }
  });

  it("gives the worker its own label and words, the other bot's account and the reviewer", async () => {
    const config = parseConfig(await combined());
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
    const settings = composed.settingsFor({ forgeId: "main", slug: SLUG });
    assert.ok(settings !== null);
    assert.deepEqual(settings.consent, { mode: "label", label: "hail" });
    const { fix, review, retry, extend, unhold } = settings.tags;
    const words = [fix, review, retry, extend, unhold];
    const own = ["hail:fix", "hail:review", "hail:retry", "hail:extend", "hail:unhold"];
    assert.deepEqual(words, own);
    assert.deepEqual(settings.holdMarkers, ["hail:hold-merge", "bot:hold-merge"]);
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

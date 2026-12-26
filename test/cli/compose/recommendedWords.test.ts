// Every command word that a text on a pull request recommends is one the command handler listens for.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";

import { fixedConfig } from "../../../src/cli/compose/configNow.js";
import { composeHandlerDeps } from "../../../src/cli/compose/handlerDeps.js";
import { JobModes } from "../../../src/cli/compose/jobModes.js";
import { toLoopLimits } from "../../../src/cli/compose/limits.js";
import { parseConfig } from "../../../src/config/parse.js";
import { configFor } from "../../../src/config/resolve.js";
import { commandsIn } from "../../../src/pipeline/handlers/commandRead.js";
import type { CommandName } from "../../../src/pipeline/handlers/commandRead.js";
import { usualActions } from "../../../src/pipeline/notices.js";
import { minimal } from "../../config/fixtures.js";
import { MemoryLogger } from "../../fakes/logger.js";
import { createHarness } from "../../pipeline/handlers/harness.js";

const SLUG = "octo-org/widgets";

/** The settings and the limits of a repository whose operator renamed every command word. */
function renamed() {
  const base = minimal();
  const names = ["fix", "review", "retry", "extend", "approve", "unhold", "clear_review"] as const;
  const words = Object.fromEntries(names.map((name) => [name, `own:${name}-it`]));
  const config = parseConfig({
    ...base,
    defaults: { ...(base["defaults"] as object), commands: { ...words, hold: "own:hold-it" } },
    repos: { [SLUG]: {} },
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
  const settings = composed.settingsFor({ forgeId: "main", slug: SLUG });
  const repo = configFor(config, SLUG);
  assert.ok(settings !== null && repo !== undefined);
  return { settings, limits: toLoopLimits(repo) };
}

it("a renamed word that a notice recommends is a command, and the one it means", () => {
  const { settings, limits } = renamed();
  const { tags } = settings;
  const recommended: readonly (readonly [string, CommandName])[] = [
    [tags.retry, "retry"],
    [limits.extendCommand, "extend"],
    [tags.unhold, "unhold"],
    [tags.clearReview, "clearReview"],
    [tags.fix, "fix"],
  ];
  for (const [word, command] of recommended) {
    assert.match(word, /^own:/u, `the configured word for ${command} does not reach the notice`);
    assert.deepEqual(commandsIn(word, settings), [command]);
  }
  const [advice = ""] = usualActions("fix-failed", tags.retry);
  const [, quoted = ""] = /`([^`]+)`/u.exec(advice) ?? [];
  assert.deepEqual(commandsIn(quoted, settings), ["retry"]);
});

it("no text of the pipeline names a command word that a configuration can change", () => {
  const root = fileURLToPath(new URL("../../../src/pipeline/", import.meta.url));
  /** The files that hold the default words. */
  const defaults = ["consent/policy.ts", "handlers/deps.ts", "limits/loopTypes.ts", "trust.ts"];
  const found = readdirSync(root, { recursive: true, encoding: "utf8" })
    .map((file) => file.split(path.sep).join("/"))
    .filter((file) => file.endsWith(".ts") && !defaults.includes(file))
    .filter((file) =>
      readFileSync(path.join(root, file), "utf8")
        .split("\n")
        .some((line) => !/^\s*(?:\/?\*|\/\/)/u.test(line) && /\bbot:[a-z]/u.test(line)),
    );
  assert.deepEqual(found, []);
});

it("no text of the pipeline asks for a retry without the word for it", () => {
  const root = fileURLToPath(new URL("../../../src/pipeline/", import.meta.url));
  const found = readdirSync(root, { recursive: true, encoding: "utf8" }).filter(
    (file) =>
      file.endsWith(".ts") &&
      readFileSync(path.join(root, file), "utf8")
        .split("\n")
        .some((line) => !/^\s*(?:\/?\*|\/\/)/u.test(line) && /\bask for a retry\b/iu.test(line)),
  );
  assert.deepEqual(found, []);
});

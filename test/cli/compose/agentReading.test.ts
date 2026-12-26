import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  agentReadingFindings,
  assertAgentReading,
  readableSignIns,
} from "../../../src/cli/compose/agentReading.js";
import { ComposeError } from "../../../src/cli/compose/runtime.js";
import { parseConfig } from "../../../src/config/parse.js";
import type { ForgeRegistry, RepoMeta } from "../../../src/forge/types.js";
import { createRunnerRegistry } from "../../../src/runners/registry.js";
import { minimal } from "../../config/fixtures.js";
import type { Raw } from "../../config/fixtures.js";

const registry = createRunnerRegistry([
  { id: "claude", adapter: "claude-code" },
  { id: "codex", adapter: "codex" },
  { id: "gemini", adapter: "gemini" },
]);
const cli = (adapter: string): Raw => ({ type: "cli", adapter, auth: { mode: "subscription" } });

/** The one repository, with one agent for each of the two roles. */
function configOf(entry: Raw, review = "claude", fix = "codex", more: Raw = {}) {
  const roles = { review: { agents: [review], ...more }, fix: { agents: [fix] } };
  return parseConfig(
    minimal({
      agents: { claude: cli("claude-code"), codex: cli("codex"), gemini: cli("gemini") },
      defaults: { trust: { maintainers: [{ id: "1001", login: "alice" }] }, roles },
      repos: { "octo-org/widgets": entry },
    }),
  );
}

const forgesWith = (isPublic?: RepoMeta["isPublic"]): ForgeRegistry =>
  ({
    defaultForgeId: "main",
    get: () => ({ repo: isPublic === undefined ? {} : { isPublic } }),
  }) as unknown as ForgeRegistry;
const PRIVATE = forgesWith(() => Promise.resolve(false));
const BOTH = { accept_agents_read_worker_files: ["fix", "resolve"] };

const look = (
  config: ReturnType<typeof configOf>,
  { forges = PRIVATE, places = [] as string[], platform = "linux" as NodeJS.Platform } = {},
) =>
  agentReadingFindings({
    ...{ config, registry, platform, forges },
    signIns: () => Promise.resolve(places),
  });
const text = (issues: readonly { path: string; message: string }[]): string =>
  issues.map((one) => `${one.path}: ${one.message}`).join("\n");

describe("agents that read outside their checkout, in a live repository", () => {
  it("refuses each role whose agent is not known to stay inside, and names both", async () => {
    const { problems } = await look(configOf({}));
    assert.equal(problems.length, 2);
    assert.match(text(problems), /roles\.fix: the agent codex can read files outside/u);
    assert.match(text(problems), /roles\.resolve: the agent codex/u);
    assert.match(text(problems), /adding fix to .*accept_agents_read_worker_files/u);
    assert.doesNotMatch(text(problems), /claude/u, "its read-only profile was seen to refuse");
  });

  it("takes an agent that nobody has tried like one that reads, a stand-in included", async () => {
    const { problems } = await look(configOf(BOTH, "claude", "codex", { failover: ["gemini"] }));
    assert.match(text(problems), /roles\.review: nobody has seen the agent gemini/u);
  });

  it("accepts per role, and says at every start what that means", async () => {
    const { problems, warnings } = await look(configOf(BOTH));
    assert.deepEqual(problems, []);
    assert.equal(warnings.length, 2);
    assert.match(text(warnings), /everything the worker's user can read may end up/u);
    const other = await look(configOf({ accept_agents_read_worker_files: ["review"] }));
    assert.equal(other.problems.length, 2, "review says nothing about fix and resolve");
  });

  it("lets nothing accept it for a public repository, or one that cannot be asked about", async () => {
    for (const forges of [
      forgesWith(() => Promise.resolve(true)),
      forgesWith(() => Promise.reject(new Error("no answer"))),
      forgesWith(),
    ]) {
      const { problems } = await look(configOf(BOTH), { forges });
      assert.equal(problems.length, 2);
      assert.match(text(problems), /No setting accepts that/u);
    }
  });

  it("refuses while a sign-in of another program is readable, and only warns on Windows", async () => {
    const places = ["~/.config/gh"];
    const posix = await look(configOf(BOTH), { places });
    assert.match(text(posix.problems), /can read sign-ins of other programs \(~\/\.config\/gh\)/u);
    const windows = await look(configOf(BOTH), { places, platform: "win32" });
    assert.deepEqual(windows.problems, []);
    assert.match(text(windows.warnings), /cannot be told on Windows/u);
  });

  it("does not look at a repository in shadow mode", async () => {
    const { problems, warnings } = await look(configOf({ mode: "shadow" }), { places: ["~/.ssh"] });
    assert.deepEqual([...problems, ...warnings], []);
  });

  it("stops a start with every problem, and passes the warnings on when there is none", async () => {
    const warned: string[] = [];
    const start = (entry: Raw): Promise<void> =>
      assertAgentReading(
        {
          ...{ config: configOf(entry), registry, platform: "linux", forges: PRIVATE },
          signIns: () => Promise.resolve([]),
        },
        (issue) => warned.push(issue.path),
      );
    await assert.rejects(start({}), ComposeError);
    await start(BOTH);
    assert.equal(warned.length, 2);
  });
});

describe("the look for sign-ins of other programs", () => {
  it("names the places that are there and readable, and no others", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "hail-home-"));
    try {
      assert.deepEqual(await readableSignIns(home), []);
      await mkdir(path.join(home, ".config", "gh"), { recursive: true });
      await writeFile(path.join(home, ".npmrc"), "an invented line\n");
      await access(path.join(home, ".npmrc"));
      assert.deepEqual(await readableSignIns(home), ["~/.config/gh", "~/.npmrc"]);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { assertRootIsolation, warnUncheckedFixes } from "../../src/cli/compose/startChecks.js";
import { checkConfig } from "../../src/config/check.js";
import { parseConfigText } from "../../src/config/parse.js";
import { configFor, routeRepo } from "../../src/config/resolve.js";
import type { HailConfig } from "../../src/config/types.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = async (...parts: string[]): Promise<string> =>
  (await readFile(path.join(root, ...parts), "utf8")).replace(/\r\n/gu, "\n");
const example = (): Promise<string> => read("examples", "try-shadow-mode.yaml");

describe("docs/try-shadow-mode.md", () => {
  it("shows the whole example file, word for word", async () => {
    const page = await read("docs", "try-shadow-mode.md");
    const blocks = [...page.matchAll(/^```yaml\n([\s\S]*?)^```$/gmu)].map((match) => match[1]);
    assert.deepEqual(blocks, [await example()]);
  });

  /** What a worker with agents says at its start about this configuration; it throws when it refuses. */
  const startOf = async (config: HailConfig): Promise<string> => {
    const said: string[] = [];
    const options = {
      capabilities: new Set(["workspace", "agent"] as const),
      warn: (text: string) => said.push(text),
    };
    const dir = await mkdtemp(path.join(tmpdir(), "hail-try-"));
    const workspace = {
      ...config.workspace,
      root: path.join(dir, "work"),
      host_root: path.join(dir, "host"),
    };
    try {
      await mkdir(workspace.root);
      await mkdir(workspace.host_root, { mode: 0o700 });
      await assertRootIsolation({ ...config, workspace }, options);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    warnUncheckedFixes(config, options);
    return said.join("");
  };

  it("passes the checks a worker makes at its start, without a warning", async () => {
    const text = await example();
    const check = checkConfig(text);
    assert.equal(check.ok, true);
    assert.deepEqual(check.warnings, []);
    const config = parseConfigText(text);
    assert.equal(await startOf(config), "");
    assert.ok(config.routing.instance_id !== undefined, "a worker needs a name for its lease");

    for (const slug of Object.keys(config.repos)) {
      assert.equal(routeRepo(config, slug), "shadow", slug);
      const required = configFor(config, slug)?.checks.required ?? [];
      assert.ok(required.length > 0, "without a required check nothing ever would merge");
      for (const { source } of required) assert.ok(source !== undefined, "bound to its app");
    }
  });

  it("bounds what a trial can cost: runs per pull request, runs per day, minutes per run", async () => {
    const config = parseConfigText(await example());
    const windows = config.budgets.limits.map(({ window, unit }) => `${unit} ${window}`);
    assert.deepEqual(windows, ["agent_runs per_pr", "agent_runs per_day"]);
    for (const agent of Object.values(config.agents)) assert.equal(agent.timeout, "20m");
    assert.equal(config.jobs.concurrency, 1);
  });

  it("the changes it offers for one agent program load and start as described", async () => {
    const text = await example();
    const codexOnly = parseConfigText(text.replace("adapter: claude-code", "adapter: codex"));
    assert.equal(await startOf(codexOnly), "");

    const claudeOnly = text
      .replace("adapter: codex", "adapter: claude-code")
      .replace(", min_enforcement: sandboxed", "");
    await assert.rejects(startOf(parseConfigText(claudeOnly)), /accept_detection_only/u);
    const accepted = claudeOnly.replace(
      "workspace:\n",
      "workspace:\n  accept_detection_only: true\n",
    );
    assert.match(await startOf(parseConfigText(accepted)), /detected, not prevented/u);
  });
});

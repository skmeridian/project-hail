import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { checkConfig } from "../../src/config/check.js";
import { loadConfig } from "../../src/config/load.js";
import { configFor } from "../../src/config/resolve.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

describe("docs/setup.md", () => {
  it("the install configuration loads, with nothing that keeps a worker from starting", async () => {
    const page = await readFile(path.join(root, "docs", "setup.md"), "utf8");
    const blocks = [...page.matchAll(/^```yaml\n([\s\S]*?)^```$/gmu)].map((match) => match[1]);
    const text = blocks.find((block) => block?.startsWith("# Permanent install."));
    assert.ok(text, "the page has one install configuration");
    const check = checkConfig(text);
    assert.equal(check.ok, true, check.problems.map((issue) => issue.message).join("\n"));
    assert.deepEqual(check.startProblems, []);
    assert.deepEqual(
      check.warnings.map((issue) => `${issue.path}: ${issue.message}`),
      [],
    );
  });

  it("the example with two repositories fits the install configuration and keeps their commands apart", async () => {
    const page = await readFile(path.join(root, "docs", "setup.md"), "utf8");
    const blocks = [...page.matchAll(/^```yaml\n([\s\S]*?)^```$/gmu)].map(
      (match) => match[1] ?? "",
    );
    const whole = blocks.find((block) => block.startsWith("# Permanent install.")) ?? "";
    const two = blocks.find((block) => /^repos:[\s\S]*pytest/u.test(block)) ?? "";
    assert.notEqual(two, "");
    const check = checkConfig(whole.slice(0, whole.indexOf("\nrepos:") + 1) + two);
    assert.equal(check.ok, true, check.problems.map((issue) => issue.message).join("\n"));
    const { config } = await loadConfig({
      env: { HAIL_CONFIG: whole.slice(0, whole.indexOf("\nrepos:") + 1) + two },
      files: { readText: () => Promise.reject(new Error("no file is read")) },
    });
    const commands = (repo: string) =>
      configFor(config, repo)?.checks.commands.map(({ run }) => run);
    assert.deepEqual(commands("octo-org/practice"), [["npm", "test"]]);
    assert.deepEqual(commands("octo-org/widgets"), [["pytest"]]);
  });

  it("the example that accepts what an agent reads fits the install configuration", async () => {
    const page = await readFile(path.join(root, "docs", "setup.md"), "utf8");
    const blocks = [...page.matchAll(/^```yaml\n([\s\S]*?)^```$/gmu)].map(
      (match) => match[1] ?? "",
    );
    const whole = blocks.find((block) => block.startsWith("# Permanent install.")) ?? "";
    const live = blocks.find((block) => block.includes("accept_agents_read_worker_files")) ?? "";
    assert.notEqual(live, "");
    const { config } = await loadConfig({
      env: { HAIL_CONFIG: whole.slice(0, whole.indexOf("\nrepos:") + 1) + live },
      files: { readText: () => Promise.reject(new Error("no file is read")) },
    });
    const practice = configFor(config, "octo-org/practice");
    assert.equal(practice?.mode, "live");
    assert.deepEqual(practice.accept_agents_read_worker_files, ["fix"]);
  });
});

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  describeCommand,
  matchCommandArgs,
  parseAllowedCommand,
  runsArbitraryCode,
} from "../../../src/runners/direct/commandPolicy.js";

const ROOT = "workspace";
const entry = (...parts: string[]) => parseAllowedCommand(parts, { sandboxed: false });

describe("command policy: what may be an allow-list entry", () => {
  it("recognises shells, interpreters, script runners, test runners and launchers in every spelling", () => {
    for (const command of [
      "sh",
      "bash",
      "/bin/bash",
      "cmd.exe",
      "PowerShell.EXE",
      "pwsh",
      "node",
      "node22",
      "C:\\Program Files\\nodejs\\node.exe",
      "python",
      "python3",
      "python3.12",
      "/usr/bin/python3",
      "ruby",
      "perl",
      "npm",
      "npx",
      "pnpm",
      "pnpm.cmd",
      "yarn",
      "pip3",
      "cargo",
      "go",
      "make",
      "gradlew.bat",
      "jest",
      "vitest",
      "pytest",
      "tox",
      "env",
      "xargs",
      "sudo",
      "find",
      "./tool",
      "scripts/check",
      "scripts\\check.cmd",
      "..\\tool",
    ]) {
      assert.equal(runsArbitraryCode(command), true, command);
      assert.throws(() => entry(command), /runs code it is given/u, command);
      assert.equal(
        parseAllowedCommand([command], { sandboxed: true }).command,
        command,
        `${command} with a sandbox`,
      );
    }
    for (const command of ["git", "lint-all", "/usr/bin/git", "C:\\Tools\\git.exe", "sha256sum"]) {
      assert.equal(runsArbitraryCode(command), false, command);
    }
  });

  it("rejects malformed entries", () => {
    assert.throws(() => entry(), /must start with a command name/u);
    assert.throws(() => entry(""), /must start with a command name/u);
    assert.throws(() => entry("{text}"), /cannot be a placeholder/u);
    assert.throws(() => entry("git", "a\0b"), /NUL/u);
    assert.throws(() => entry("git", "add", "{paths}", "{path}"), /must be the last/u);
    assert.throws(() => entry("git", "add", "{anything}"), /unknown placeholder/u);
  });

  it("describes an entry the way it was configured", () => {
    assert.equal(describeCommand(entry("git", "add", "--", "{paths}")), "git add -- {paths}");
    assert.equal(describeCommand(entry("lint-all")), "lint-all");
  });
});

describe("command policy: matching the whole argument vector", () => {
  const match = (parts: string[], args: string[]) => {
    const [command = "", ...shape] = parts;
    return matchCommandArgs(entry(command, ...shape), args, ROOT);
  };

  it("accepts exactly the configured shape", () => {
    assert.deepEqual(match(["lint-all"], []), []);
    assert.deepEqual(match(["git", "diff", "--stat"], ["diff", "--stat"]), ["diff", "--stat"]);
    assert.deepEqual(match(["git", "show", "{path}"], ["show", "src//a.ts"]), ["show", "src/a.ts"]);
    assert.deepEqual(match(["git", "add", "{paths}"], ["add", "a", "b/c"]), ["add", "a", "b/c"]);
    assert.deepEqual(match(["git", "commit", "-m", "{text}"], ["commit", "-m", "fix: x"]), [
      "commit",
      "-m",
      "fix: x",
    ]);
  });

  it("rejects more, fewer or different arguments", () => {
    assert.equal(match(["lint-all"], ["--fix"]), undefined);
    assert.equal(match(["git", "diff", "--stat"], ["diff"]), undefined);
    assert.equal(match(["git", "diff", "--stat"], ["diff", "--stat", "x"]), undefined);
    assert.equal(match(["git", "diff", "--stat"], ["diff", "--STAT"]), undefined);
    assert.equal(match(["git", "show", "{path}"], ["show", "a", "b"]), undefined);
    assert.equal(match(["git", "add", "{paths}"], ["add"]), undefined);
  });

  it("never lets a placeholder become an option or leave the workspace", () => {
    assert.equal(match(["git", "commit", "-m", "{text}"], ["commit", "-m", "-x"]), undefined);
    assert.equal(match(["git", "commit", "-m", "{text}"], ["commit", "-m", ""]), undefined);
    assert.equal(match(["git", "show", "{path}"], ["show", "--output=x"]), undefined);
    assert.equal(match(["git", "show", "{path}"], ["show", "../x"]), undefined);
    assert.equal(match(["git", "show", "{path}"], ["show", "/etc/hostname"]), undefined);
    assert.equal(match(["git", "show", "{path}"], ["show", ".git/config"]), undefined);
    assert.equal(match(["git", "add", "{paths}"], ["add", "ok", "-A"]), undefined);
  });
});

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  checkGitVersion,
  gitSafetyEnv,
  gitSafetyFilesUnder,
  isGitSafetyName,
  planGitSafety,
} from "../../../src/runners/process/gitSafety.js";
import type { GitSafetyInput } from "../../../src/runners/process/gitSafety.js";

/** Assembled at run time: an obviously non-personal identity that reaches nobody. */
const identity = { name: "hail-bot", email: ["hail-bot", "noreply.hail.invalid"].join("@") };

describe("checkGitVersion", () => {
  it("accepts 2.32 and later, in every spelling git prints", () => {
    const accepted: [string, string][] = [
      ["git version 2.32.0", "2.32.0"],
      ["git version 2.32", "2.32"],
      ["git version 2.53.0\n", "2.53.0"],
      ["git version 2.45.1.windows.1\r\n", "2.45.1"],
      ["git version 2.39.5 (Apple Git-154)\n", "2.39.5"],
      ["git version 2.50.0.rc1", "2.50.0"],
      ["git version 3.0.0", "3.0.0"],
      ["git version 10.1.0", "10.1.0"],
    ];
    for (const [output, version] of accepted) {
      assert.deepEqual(checkGitVersion(output), { ok: true, version }, output);
    }
  });

  it("refuses an older git by version", () => {
    for (const [output, version] of [
      ["git version 2.31.9", "2.31.9"],
      ["git version 2.9.5", "2.9.5"],
      ["git version 1.99.0", "1.99.0"],
      ["git version 2.30.2.windows.1\r\n", "2.30.2"],
    ] as const) {
      assert.deepEqual(checkGitVersion(output), { ok: false, reason: "too-old", version }, output);
    }
  });

  it("fails closed on output it cannot read", () => {
    for (const output of [
      undefined,
      null,
      "",
      "\n",
      "git: command not found",
      "version 2.45.1",
      "git version two",
      "git version 2",
      "hub version 2.45.1\ngit version 2.45.1",
      "git version 2.45x",
      42 as unknown as string,
    ]) {
      assert.deepEqual(
        checkGitVersion(output),
        { ok: false, reason: "unreadable" },
        String(output),
      );
    }
  });
});

describe("gitSafetyEnv", () => {
  const files = gitSafetyFilesUnder("/host/git-safety-run-1", identity);
  const settingsOf = (
    env: Readonly<Record<string, string>>,
  ): Record<string, string | undefined> => {
    const settings: Record<string, string | undefined> = {};
    for (let i = 0; i < Number(env["GIT_CONFIG_COUNT"]); i += 1) {
      settings[env[`GIT_CONFIG_KEY_${String(i)}`] ?? ""] = env[`GIT_CONFIG_VALUE_${String(i)}`];
    }
    return settings;
  };

  it("replaces every key that names a program git starts by itself, and sets the bot identity", () => {
    const env = gitSafetyEnv(files);
    assert.deepEqual(settingsOf(env), {
      "core.fsmonitor": "false",
      "protocol.ext.allow": "never",
      "user.name": "hail-bot",
      "user.email": identity.email,
      "core.editor": "true",
      "sequence.editor": "true",
      "core.pager": "cat",
      "core.askPass": "",
      "credential.helper": "",
      "commit.gpgSign": "false",
      "tag.gpgSign": "false",
      "gpg.format": "openpgp",
      "gpg.program": "true",
      "gpg.openpgp.program": "true",
      "gpg.ssh.program": "true",
      "gpg.x509.program": "true",
      "core.hooksPath": files.hooksDir,
    });
    const others = Object.keys(env).filter((name) => !/^GIT_CONFIG_(?:KEY|VALUE)_\d+$/u.test(name));
    assert.deepEqual(others.sort(), [
      "GIT_CONFIG_COUNT",
      "GIT_CONFIG_GLOBAL",
      "GIT_CONFIG_NOSYSTEM",
      "GIT_EDITOR",
      "GIT_PAGER",
      "GIT_SEQUENCE_EDITOR",
    ]);
    assert.equal(Object.keys(env).length, 6 + 2 * 17, "nothing beyond the block");
    for (const name of Object.keys(env)) assert.equal(isGitSafetyName(name.toLowerCase()), true);
  });

  it("does not set diff.external: an empty value would make git diff fail", () => {
    assert.equal("diff.external" in settingsOf(gitSafetyEnv(files)), false);
  });
});

describe("planGitSafety", () => {
  const base: GitSafetyInput = {
    gitVersion: "git version 2.45.1",
    identity,
    hostScratchRoot: "/var/lib/hail/host",
    runId: "run-1",
    agentWritable: ["/var/lib/hail/work/job-1/scratch", "/var/lib/hail/work/job-1/repo"],
    platform: "linux",
  };

  it("places the run's files directly under the host-only root", () => {
    const plan = planGitSafety(base);
    assert.deepEqual(plan, {
      ok: true,
      hostRunDir: "/var/lib/hail/host/git-safety-run-1",
      files: {
        hooksDir: "/var/lib/hail/host/git-safety-run-1/hooks",
        globalConfig: "/var/lib/hail/host/git-safety-run-1/gitconfig",
        identity,
      },
    });
  });

  it("refuses a host root the agent could reach, on either platform", () => {
    const refused: Partial<GitSafetyInput>[] = [
      { hostScratchRoot: "/var/lib/hail/work/job-1/scratch" },
      { hostScratchRoot: "/var/lib/hail/work/job-1/scratch/host" },
      { hostScratchRoot: "/var/lib/hail/work/job-1/repo/.git/x" },
      // The workspace's agent directory, above the checkout.
      {
        hostScratchRoot: "/var/lib/hail/work/job-1/host",
        agentWritable: ["/var/lib/hail/work/job-1"],
      },
      { hostScratchRoot: "/var/lib/hail/work/job-1/scratch/../scratch/host" },
      { agentWritable: ["/var/lib/hail/host/git-safety-run-1/hooks"] },
      { hostScratchRoot: "host" },
      { hostScratchRoot: "" },
      { hostScratchRoot: undefined },
      {
        platform: "win32",
        hostScratchRoot: "C:\\Hail\\Work\\JOB-1\\scratch\\host",
        agentWritable: ["c:\\hail\\work\\job-1\\scratch"],
      },
    ];
    for (const over of refused) {
      const plan = planGitSafety({ ...base, ...over });
      assert.equal(plan.ok, false, JSON.stringify(over));
    }
    const windows = planGitSafety({
      ...base,
      platform: "win32",
      hostScratchRoot: "C:\\Hail\\host",
      agentWritable: ["C:\\Hail\\work\\job-1"],
    });
    assert.equal(windows.ok && windows.files.hooksDir, "C:\\Hail\\host\\git-safety-run-1\\hooks");
  });

  it("refuses a missing or malformed identity, an unsafe run id and an old git, without echoing values", () => {
    const refused: Partial<GitSafetyInput>[] = [
      { identity: undefined },
      { identity: { name: " ", email: identity.email } },
      { identity: { name: "hail-bot <x>", email: identity.email } },
      { identity: { name: "hail-bot", email: "" } },
      { identity: { name: "hail-bot", email: "a b" } },
      { identity: { name: "hail-bot", email: "x\r\ny" } },
      { runId: "" },
      { runId: ".." },
      { runId: "a/b" },
      { runId: "a\\b" },
      { gitVersion: "git version 2.20.1" },
      { gitVersion: undefined },
    ];
    for (const over of refused) {
      const plan = planGitSafety({ ...base, ...over });
      assert.equal(plan.ok, false, JSON.stringify(over));
      if (!plan.ok)
        assert.ok(!plan.problem.includes(identity.email) && !plan.problem.includes("/var/lib"));
    }
  });
});

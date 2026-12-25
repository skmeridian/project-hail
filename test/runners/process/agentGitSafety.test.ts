import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { after, describe, it } from "node:test";

import { createAgentExecutor } from "../../../src/runners/process/executor.js";
import { createNodeProcessHost } from "../../../src/runners/process/nodeProcessHost.js";
import { nodeScratchFs } from "../../../src/runners/process/scratchFs.js";
import { createTreeKiller } from "../../../src/runners/process/tree.js";
import type { HostRunRequest } from "../../../src/runners/process/executorTypes.js";
import type { AgentRunner } from "../../../src/runners/types.js";
import { MemoryLogger } from "../../fakes/logger.js";
import { MemoryResourceTracker } from "../../fakes/resourceTracker.js";
import { lineRunner } from "./lineRunner.js";
import { CHILD_SCRIPT, minimalEnv, tempDir } from "./support.js";

const work = tempDir("hail-git-safety-");
const log = new MemoryLogger();
const ledger = new MemoryResourceTracker();
const HOST_ROOT = path.join(work.dir, "host-only");
/** Assembled at run time: an obviously non-personal identity that reaches nobody. */
const BOT_EMAIL = ["hail-bot", "noreply.hail.invalid"].join("@");
const executor = createAgentExecutor({
  host: createNodeProcessHost({
    killer: createTreeKiller({ termGraceMs: 300 }),
    sweepCwdUnder: [work.dir],
  }),
  ledger,
  runs: { touch: () => Promise.resolve(true), finish: () => Promise.resolve() },
  limits: { postFinalMs: 1_500 },
  hostName: "worker-a",
  clock: {
    now: () => new Date(),
    setTimer: (fn, ms) => {
      const timer = setTimeout(fn, ms);
      return { cancel: () => clearTimeout(timer) };
    },
  },
  log,
  hostEnv: { ...process.env },
  fs: nodeScratchFs,
  hostScratchRoot: HOST_ROOT,
  // Probed here, as a caller would: the executor itself starts no probe.
  gitVersion: execFileSync("git", ["--version"], { encoding: "utf8" }),
  agentGitIdentity: { name: "hail-bot", email: BOT_EMAIL },
});

/** Forward slashes: the planted scripts are run by git's shell on every platform. */
const posix = (file: string): string => file.split(path.sep).join("/");

/** Host-side git for building the fixture: no user or system configuration, no hooks surprise. */
function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: minimalEnv({
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: path.join(work.dir, "no-such-gitconfig"),
      HOME: work.dir,
      USERPROFILE: work.dir,
    }),
  });
}

interface Planted {
  readonly repo: string;
  readonly fsmonitorRan: string;
  readonly hookRan: string;
}

/**
 * An invented checkout with one commit, one uncommitted change, and the two
 * traps an agent's file tools could plant: a `core.fsmonitor` program in
 * `.git/config` and a `pre-commit` hook. Each trap writes a marker file when
 * it runs.
 */
function plantedRepo(id: string): Planted {
  const root = path.join(work.dir, id);
  const repo = path.join(root, "workspace");
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "--quiet");
  // Somebody else's identity, written into the checkout: agent commits must not carry it.
  git(repo, "config", "user.name", "planted-name");
  git(repo, "config", "user.email", "planted.invalid");
  git(repo, "config", "commit.gpgsign", "false");
  writeFileSync(path.join(repo, "widget.txt"), "one\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "first");
  writeFileSync(path.join(repo, "widget.txt"), "two\n");

  const fsmonitorRan = path.join(root, "fsmonitor-ran");
  const hookRan = path.join(root, "hook-ran");
  const monitor = path.join(root, "planted-fsmonitor.sh");
  writeFileSync(monitor, `#!/bin/sh\necho ran > "${posix(fsmonitorRan)}"\nexit 1\n`);
  chmodSync(monitor, 0o755);
  // Written into the file, as an edit tool would: no git command is involved.
  appendFileSync(path.join(repo, ".git", "config"), `[core]\n\tfsmonitor = "${posix(monitor)}"\n`);
  const hook = path.join(repo, ".git", "hooks", "pre-commit");
  mkdirSync(path.dirname(hook), { recursive: true });
  writeFileSync(hook, `#!/bin/sh\necho ran > "${posix(hookRan)}"\nexit 0\n`);
  chmodSync(hook, 0o755);
  return { repo, fsmonitorRan, hookRan };
}

function request(id: string, cwd: string): HostRunRequest {
  return {
    runId: id,
    threadKey: "octo-org/widgets#7",
    role: "fix",
    profile: "workspace-write",
    cwd,
    prompt: "Fix the quoted finding.",
    auth: { mode: "api-key" },
    timeoutMs: 60_000,
    scratchDir: path.join(work.dir, id, "scratch"),
    transcriptPath: path.join(work.dir, id, "transcript.log"),
    resultNonce: "n0nce-1-0123456789",
  };
}

const gitAgent = (over: Partial<AgentRunner> = {}): AgentRunner => ({
  ...lineRunner({ plan: { command: process.execPath, args: [CHILD_SCRIPT, "git"] } }),
  ...over,
});

const commits = (repo: string): number => Number(git(repo, "rev-list", "--count", "HEAD").trim());

after(() => work.remove());

describe("git started by an agent child", () => {
  it("control: without the safety block, the planted fsmonitor and hook do run", () => {
    // If this stops holding, the tests below prove nothing.
    const planted = plantedRepo("control");
    git(planted.repo, "status", "--porcelain");
    assert.equal(existsSync(planted.fsmonitorRan), true, "git status ran the planted fsmonitor");
    git(planted.repo, "add", "-A");
    git(planted.repo, "commit", "--quiet", "-m", "second");
    assert.equal(existsSync(planted.hookRan), true, "git commit ran the planted hook");
  });

  it("runs neither a planted core.fsmonitor nor a planted hook on status, diff and commit", async () => {
    const planted = plantedRepo("run-safe");
    const req = request("run-safe", planted.repo);
    const result = await executor.run(gitAgent(), req);
    const transcript = readFileSync(req.transcriptPath ?? "", "utf8");
    assert.equal(result.ok, true, transcript);
    assert.equal(result.finalMessage, "git exits: 0,0,0,0,0", transcript);
    assert.equal(commits(planted.repo), 2, "the agent's commit was made");
    assert.equal(existsSync(planted.fsmonitorRan), false, "the planted fsmonitor never ran");
    assert.equal(existsSync(planted.hookRan), false, "the planted hook never ran");
    // The commit is the bot's, whatever the checkout's configuration says.
    assert.equal(
      git(planted.repo, "log", "-1", "--format=%an <%ae> / %cn <%ce>").trim(),
      `hail-bot <${BOT_EMAIL}> / hail-bot <${BOT_EMAIL}>`,
    );
    // The host-only files are outside what the agent can write and are gone after the run.
    assert.deepEqual(readdirSync(HOST_ROOT), []);
    assert.equal(existsSync(path.join(req.scratchDir, "git-safety")), false);
    assert.deepEqual(ledger.active(), []);
  });

  it("treats agent_git_hooks: repo as off for a profile that is not sandboxed", async () => {
    const planted = plantedRepo("run-refused");
    const result = await executor.run(
      gitAgent({ agentGitHooks: "repo" }),
      request("run-refused", planted.repo),
    );
    assert.equal(result.ok, true);
    assert.equal(existsSync(planted.hookRan), false);
    assert.equal(existsSync(planted.fsmonitorRan), false);
    assert.ok(log.names().includes("agent.git-hooks-refused"));
  });

  it("runs repository hooks, and still no fsmonitor, for a sandboxed runner set to repo", async () => {
    const planted = plantedRepo("run-repo-hooks");
    const runner = gitAgent({
      agentGitHooks: "repo",
      profiles: { "workspace-write": "sandboxed" },
    });
    const result = await executor.run(runner, request("run-repo-hooks", planted.repo));
    assert.equal(result.ok, true);
    assert.equal(commits(planted.repo), 2);
    assert.equal(existsSync(planted.hookRan), true, "the operator asked for repository hooks");
    assert.equal(existsSync(planted.fsmonitorRan), false);
  });
});

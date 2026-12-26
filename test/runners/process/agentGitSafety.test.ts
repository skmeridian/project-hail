import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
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
  scrub: (text) => text,
  transcriptMaxBytes: 1024 ** 2,
  freeSpace: () => Promise.resolve({ disk: null, memory: null }),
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

/** The environment of host-side git: no user or system configuration, and no safety block. */
const plainEnv = (): Record<string, string> =>
  minimalEnv({
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: path.join(work.dir, "no-such-gitconfig"),
    GIT_TERMINAL_PROMPT: "0",
    HOME: work.dir,
    USERPROFILE: work.dir,
  });

/** Host-side git, for building a fixture and for the control cases. Throws when git fails. */
function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: plainEnv() });
}

/** Host-side git that may fail (a trap that ran can make the command fail). Never throws. */
function tryGit(cwd: string, args: string[], input?: string): string {
  const done = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: plainEnv(),
    ...(input === undefined ? {} : { input }),
  });
  return done.stdout;
}

/** The traps a fixture can carry. Each is a program that writes a marker file when it runs. */
const TRAPS = [
  "fsmonitor",
  "hook",
  "editor",
  "sequence-editor",
  "gpg",
  "credential-helper",
  "askpass",
  "pager",
  "included-fsmonitor",
  "external-diff",
  "filter",
] as const;
type Trap = (typeof TRAPS)[number];

interface Planted {
  readonly repo: string;
  /** The program planted for a trap, as written into the configuration. */
  program(trap: Trap): string;
  /** True once the trap's program has run. */
  ran(trap: Trap): boolean;
  /** Every trap that ran, in a fixed order. */
  allRan(): Trap[];
}

/**
 * An invented checkout with one commit and one uncommitted change, and the
 * named traps planted the way an agent's file tools could plant them: lines
 * appended to `.git/config`, a file it includes, and a file under
 * `.git/hooks`. No git command is involved in planting.
 */
function plantedRepo(id: string, traps: readonly Trap[]): Planted {
  const root = path.join(work.dir, id);
  const repo = path.join(root, "workspace");
  mkdirSync(repo, { recursive: true });
  const marker = (trap: Trap): string => path.join(root, `${trap}-ran`);
  const program = (trap: Trap): string => posix(path.join(root, `planted-${trap}.sh`));
  /** Writes the trap's program; `then` is what it does after leaving its marker. */
  const write = (trap: Trap, file: string, then: string): void => {
    writeFileSync(file, `#!/bin/sh\necho ran > "${posix(marker(trap))}"\n${then}\n`);
    chmodSync(file, 0o755);
  };
  for (const trap of TRAPS) {
    // The filter must pass the content through; the fsmonitor answers "ask again".
    const then = trap === "filter" ? "cat" : trap.endsWith("fsmonitor") ? "exit 1" : "exit 0";
    write(trap, path.join(root, `planted-${trap}.sh`), then);
  }

  git(repo, "init", "--quiet");
  // Somebody else's identity, written into the checkout: agent commits must not carry it.
  git(repo, "config", "user.name", "planted-name");
  git(repo, "config", "user.email", "planted.invalid");
  writeFileSync(path.join(repo, "widget.txt"), "one\n");
  if (traps.includes("filter")) {
    writeFileSync(path.join(repo, ".gitattributes"), "*.txt filter=planted\n");
  }
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "first");
  writeFileSync(path.join(repo, "widget.txt"), "two\n");

  const has = (trap: Trap): boolean => traps.includes(trap);
  const line = (key: string, trap: Trap): string =>
    has(trap) ? `\t${key} = "${program(trap)}"\n` : "";
  const config =
    "[core]\n" +
    line("fsmonitor", "fsmonitor") +
    line("editor", "editor") +
    line("askPass", "askpass") +
    line("pager", "pager") +
    (has("sequence-editor") ? `[sequence]\n${line("editor", "sequence-editor")}` : "") +
    (has("gpg")
      ? `[gpg]\n${line("program", "gpg")}[commit]\n\tgpgSign = true\n[tag]\n\tgpgSign = true\n`
      : "") +
    (has("credential-helper") ? `[credential]\n${line("helper", "credential-helper")}` : "") +
    (has("external-diff") ? `[diff]\n${line("external", "external-diff")}` : "") +
    (has("filter") ? `[filter "planted"]\n${line("clean", "filter")}` : "") +
    // An included file cannot be switched off by a key; what it sets can still be outranked.
    (has("included-fsmonitor") ? "[include]\n\tpath = planted-extra.cfg\n" : "");
  appendFileSync(path.join(repo, ".git", "config"), config);
  if (has("included-fsmonitor")) {
    writeFileSync(
      path.join(repo, ".git", "planted-extra.cfg"),
      `[core]\n${line("fsmonitor", "included-fsmonitor")}`,
    );
  }
  if (has("hook")) {
    const hook = path.join(repo, ".git", "hooks", "pre-commit");
    mkdirSync(path.dirname(hook), { recursive: true });
    write("hook", hook, "exit 0");
  }
  const ran = (trap: Trap): boolean => existsSync(marker(trap));
  return { repo, program, ran, allRan: () => TRAPS.filter(ran) };
}

/** The traps the safety block is meant to stop. */
const NEUTRALISED: readonly Trap[] = [
  "fsmonitor",
  "hook",
  "editor",
  "sequence-editor",
  "gpg",
  "credential-helper",
  "askpass",
  "pager",
];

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

interface GitCommand {
  readonly args: readonly string[];
  readonly input?: string;
}
interface GitResult {
  readonly exit: number | null;
  readonly out: string;
}

/** A pretend agent that runs the given git commands in its checkout and reports each result. */
const gitAgent = (
  commands: readonly GitCommand[],
  over: Partial<AgentRunner> = {},
): AgentRunner => ({
  ...lineRunner({
    plan: { command: process.execPath, args: [CHILD_SCRIPT, "git", JSON.stringify(commands)] },
  }),
  ...over,
});

/** Runs the commands as an agent child and returns what each came to. */
async function asAgent(
  id: string,
  repo: string,
  commands: readonly GitCommand[],
  over: Partial<AgentRunner> = {},
): Promise<GitResult[]> {
  const req = request(id, repo);
  const result = await executor.run(gitAgent(commands, over), req);
  const transcript = readFileSync(req.transcriptPath ?? "", "utf8");
  assert.equal(result.ok, true, transcript);
  return JSON.parse(result.finalMessage) as GitResult[];
}

const CREDENTIAL_QUERY = "protocol=https\nhost=example.invalid\n\n";
/** What a fixer does: look, stage, commit. */
const LOOK_AND_COMMIT: readonly GitCommand[] = [
  { args: ["status", "--porcelain"] },
  { args: ["diff", "--stat"] },
  { args: ["add", "-A"] },
  { args: ["commit", "-m", "agent commit"] },
];

const commits = (repo: string): number => Number(git(repo, "rev-list", "--count", "HEAD").trim());

after(() => work.remove());

describe("git started by an agent child", () => {
  it("control: without the safety block, every planted program does run", () => {
    // If this stops holding, the cases below prove nothing.
    const planted = plantedRepo("control", NEUTRALISED);
    const { repo } = planted;
    const unsigned = ["-c", "commit.gpgSign=false"];
    tryGit(repo, ["status", "--porcelain"]);
    tryGit(repo, ["add", "-A"]);
    tryGit(repo, ["commit", "-m", "to be signed"]); // hook, then the signing program (which signs nothing)
    tryGit(repo, [...unsigned, "commit", "-m", "second"]);
    tryGit(repo, [...unsigned, "commit", "--amend"]); // editor
    tryGit(repo, [...unsigned, "rebase", "-i", "HEAD~1"]); // sequence editor
    tryGit(repo, ["credential", "fill"], CREDENTIAL_QUERY); // helper, then the prompt program
    assert.deepEqual(
      planted.allRan(),
      NEUTRALISED.filter((trap) => trap !== "pager"),
    );
    // A pager only starts on a terminal, so it is shown by what git resolves instead.
    assert.equal(tryGit(repo, ["var", "GIT_PAGER"]).trim(), planted.program("pager"));
    assert.equal(tryGit(repo, ["var", "GIT_EDITOR"]).trim(), planted.program("editor"));
  });

  it("runs none of the planted programs: fsmonitor, hook, editors, signing, credentials, pager", async () => {
    const planted = plantedRepo("run-safe", NEUTRALISED);
    const results = await asAgent("run-safe", planted.repo, [
      ...LOOK_AND_COMMIT, // 0-3; commit.gpgSign is planted true and must not apply
      { args: ["commit", "--amend"] }, // 4: would open the editor
      { args: ["rebase", "-i", "HEAD~1"] }, // 5: would open the sequence editor
      { args: ["tag", "-a", "v1", "-m", "tagged"] }, // 6: tag.gpgSign is planted true
      { args: ["commit", "-S", "--amend", "-m", "signed"] }, // 7: asks for a signature outright
      { args: ["credential", "fill"], input: CREDENTIAL_QUERY }, // 8
      { args: ["var", "GIT_PAGER"] }, // 9
      { args: ["var", "GIT_EDITOR"] }, // 10
      { args: ["var", "GIT_SEQUENCE_EDITOR"] }, // 11
      { args: ["status", "--porcelain"] }, // 12
    ]);
    const exits = results.map((entry) => entry.exit);
    assert.deepEqual(planted.allRan(), [], "no planted program ran");
    assert.deepEqual(exits.slice(0, 7), [0, 0, 0, 0, 0, 0, 0], JSON.stringify(results));
    // Asked to sign with a program that signs nothing, and asked for a credential nobody
    // can give: both fail, and neither runs anything of the checkout's.
    assert.notEqual(exits[7], 0);
    assert.notEqual(exits[8], 0);
    assert.deepEqual(
      results.slice(9, 12).map((entry) => entry.out),
      ["cat", "true", "true"],
    );
    assert.deepEqual(results[12], { exit: 0, out: "" });
    assert.equal(commits(planted.repo), 2, "the agent's commit was made");
    // The commit is the bot's, whatever the checkout's configuration says.
    assert.equal(
      git(planted.repo, "log", "-1", "--format=%an <%ae> / %cn <%ce>").trim(),
      `hail-bot <${BOT_EMAIL}> / hail-bot <${BOT_EMAIL}>`,
    );
    // The host-only files are outside what the agent can write and are gone after the run.
    assert.deepEqual(readdirSync(HOST_ROOT), []);
    assert.equal(existsSync(path.join(work.dir, "run-safe", "scratch", "git-safety")), false);
    const left = ledger.active().map((row) => row.kind);
    assert.deepEqual(left, ["transcript"], "only the log of the run stays");
  });

  it("follows an include in .git/config, and still outranks what the included file sets", async () => {
    const control = plantedRepo("include-control", ["included-fsmonitor"]);
    tryGit(control.repo, ["status", "--porcelain"]);
    assert.deepEqual(control.allRan(), ["included-fsmonitor"], "the include is read");

    const planted = plantedRepo("include-safe", ["included-fsmonitor"]);
    const results = await asAgent("include-safe", planted.repo, [
      ...LOOK_AND_COMMIT,
      // The include IS followed: a key the block does not set comes through from the file.
      { args: ["config", "--get", "core.fsmonitor"] },
      { args: ["config", "--show-origin", "--get-all", "core.fsmonitor"] },
    ]);
    assert.deepEqual(planted.allRan(), []);
    assert.deepEqual(
      results.slice(0, 4).map((entry) => entry.exit),
      [0, 0, 0, 0],
    );
    assert.equal(results[4]?.out, "false", "the block's value is the one git uses");
    assert.match(results[5]?.out ?? "", /planted-extra\.cfg/u, "git did read the included file");
  });

  it("known gap: a planted clean filter and a planted diff.external still run", async () => {
    // No key switches these off: a filter is selected by .gitattributes under a name of the
    // pull request's choosing, and an empty diff.external makes git diff fail. The block does
    // not claim them; docs/runners.md says so. If git ever stops running them, this fails and
    // the documentation can be tightened.
    const planted = plantedRepo("gaps", ["filter", "external-diff"]);
    const results = await asAgent("gaps", planted.repo, [
      { args: ["status", "--porcelain"] },
      { args: ["diff"] },
      { args: ["add", "-A"] },
    ]);
    assert.deepEqual(
      results.map((entry) => entry.exit),
      [0, 0, 0],
    );
    assert.deepEqual(planted.allRan(), ["external-diff", "filter"]);
    // The form the claude-code profile requires does keep the diff program out.
    const guarded = plantedRepo("gaps-no-ext-diff", ["external-diff"]);
    await asAgent("gaps-no-ext-diff", guarded.repo, [
      { args: ["diff", "--no-ext-diff", "--no-textconv"] },
    ]);
    assert.deepEqual(guarded.allRan(), []);
  });

  it("treats agent_git_hooks: repo as off for a profile that is not sandboxed", async () => {
    const planted = plantedRepo("run-refused", ["fsmonitor", "hook"]);
    await asAgent("run-refused", planted.repo, LOOK_AND_COMMIT, { agentGitHooks: "repo" });
    assert.deepEqual(planted.allRan(), []);
    assert.ok(log.names().includes("agent.git-hooks-refused"));
  });

  it("runs repository hooks, and still no fsmonitor, for a sandboxed runner set to repo", async () => {
    const planted = plantedRepo("run-repo-hooks", ["fsmonitor", "hook"]);
    await asAgent("run-repo-hooks", planted.repo, LOOK_AND_COMMIT, {
      agentGitHooks: "repo",
      profiles: { "workspace-write": "sandboxed" },
    });
    assert.equal(commits(planted.repo), 2);
    assert.deepEqual(planted.allRan(), ["hook"], "the operator asked for repository hooks");
  });
});

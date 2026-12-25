import { mkdir, writeFile } from "node:fs/promises";

import type { Logger, TwoPhaseResourceTracker } from "../../core/types.js";
import type { HailConfig } from "../../config/types.js";
import { configFor } from "../../config/resolve.js";
import type { RepoRef } from "../../forge/types.js";
import type { FixClaimObservation } from "../../pipeline/protocol/claims.js";
import { buildChildEnv, jobDirsUnder } from "../../runners/process/envPolicy.js";
import { gitSafetyFilesUnder } from "../../runners/process/gitSafety.js";
import { withTrackedProcess } from "../../runners/process/tracked.js";
import type { TrackedSpawnDeps } from "../../runners/process/tracked.js";
import { killReasonOf } from "../../runners/types.js";
import type { ProcessHost } from "../../runners/types.js";
import { parseDuration } from "../../util/duration.js";
import { withCleanTree } from "../../workspace/cleanTree.js";
import type { CleanTree } from "../../workspace/cleanTree.js";
import type { GitRunner } from "../../workspace/git.js";
import type { WorkRootLayout } from "../../workspace/paths.js";
import type { CommitIdentity, Workspace } from "../../workspace/types.js";
import type { RunClaimedTest } from "./checkouts.js";
import { createTestCounter } from "./testCount.js";

type RunOutcome = FixClaimObservation["run"];

/** Output past this is not read. The runner's summary is then missing, and the run proves nothing. */
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
const LEDGER_SLACK_MS = 3_600_000;

/** One command the operator configured. */
export interface HostCommand {
  readonly name: string;
  /** The executable and its arguments. Never assembled from anything a pull request holds. */
  readonly run: readonly string[];
  readonly timeoutMs: number;
}

/** What is run to check a claim in one repository. */
export interface ClaimCommands {
  /** Preparation, such as installing dependencies. A failure says nothing about the claim. */
  readonly setup: readonly HostCommand[];
  readonly commands: readonly HostCommand[];
}

/** `checks.setup` and `checks.commands` of a repository; empty for one that is not configured. */
export function claimCommandsFor(config: HailConfig, repo: RepoRef): ClaimCommands {
  const found = configFor(config, repo.slug);
  if (found?.forge !== repo.forgeId) return { setup: [], commands: [] };
  const map = (list: typeof found.checks.commands): HostCommand[] =>
    list.map(({ name, run, timeout }) => ({ name, run, timeoutMs: parseDuration(timeout) }));
  return { setup: map(found.checks.setup), commands: map(found.checks.commands) };
}

/** How one command ended. */
export interface CommandEnd {
  readonly name: string;
  /** Null: it did not finish by itself (not started, killed at its limit). */
  readonly exitCode: number | null;
  /** Tests its output says were executed; null when no test summary was recognised. */
  readonly tests: number | null;
}

/**
 * What the commands prove. Pure.
 *
 * - A command that did not finish: `infra-error`.
 * - No recognised test summary: `infra-error`, passed or not. An exit code
 *   alone does not show that a test ran, and a suite that never got as far
 *   as its summary says nothing about the code.
 * - Otherwise `failed` when any command failed, else `passed`, with the
 *   number of tests executed (zero included: the judge refutes that).
 */
export function judgeRun(ends: readonly CommandEnd[]): RunOutcome {
  const unfinished = ends.find((end) => end.exitCode === null);
  if (unfinished !== undefined) {
    return { kind: "infra-error", detail: `"${unfinished.name}" did not finish` };
  }
  const counts = ends.flatMap((end) => (end.tests === null ? [] : [end.tests]));
  if (counts.length === 0) {
    return { kind: "infra-error", detail: "no configured command printed a known test summary" };
  }
  const testsRun = counts.reduce((sum, count) => sum + count, 0);
  return { kind: ends.every((end) => end.exitCode === 0) ? "passed" : "failed", testsRun };
}

/** What {@link createClaimTestRunner} needs. */
export interface ClaimTestOptions {
  readonly git: GitRunner;
  readonly layout: Pick<WorkRootLayout, "root" | "jobs">;
  readonly tracker: TwoPhaseResourceTracker;
  readonly processHost: ProcessHost;
  readonly inspect?: TrackedSpawnDeps["inspect"];
  readonly hostname: string;
  /** The host's environment. A command sees only what the child allowlist lets through. */
  readonly hostEnv: Readonly<Record<string, string | undefined>>;
  readonly identity: CommitIdentity;
  readonly log: Logger;
  commandsFor(repo: RepoRef): ClaimCommands;
  /** Default: `process.platform`. */
  readonly platform?: NodeJS.Platform;
}

/**
 * Builds the runner that checks a `fixed` claim by running the repository's
 * configured checks at the claimed commit.
 *
 * Invariants:
 * - Only configured commands are started, as configured. The test a claim
 *   names is never an argument: it only has to exist at that commit.
 * - They run in a clean tree of the commit (see `withCleanTree`), with the
 *   agents' environment allowlist and no agent key, each under its own time
 *   limit. The whole process tree is gone before this resolves.
 * - The code under test is the pull request's. What it may do is bounded by
 *   the environment and the account the worker runs as, as for an agent.
 * - One run per commit and checkout: more claims on a commit share it.
 * - Without configured commands nothing is run and no claim is verified.
 */
export function createClaimTestRunner(options: ClaimTestOptions): RunClaimedTest {
  const { log } = options;
  const platform = options.platform ?? process.platform;
  const done = new WeakMap<Workspace, Map<string, Promise<RunOutcome>>>();

  const runOne = (
    command: HostCommand,
    tree: CleanTree,
    env: Readonly<Record<string, string>>,
    claim: Parameters<RunClaimedTest>[0],
  ): Promise<CommandEnd> => {
    const [file, ...args] = command.run;
    if (file === undefined) throw new TypeError(`check "${command.name}" has no command`);
    const counter = createTestCounter();
    return withTrackedProcess(
      {
        ...{ host: options.processHost, ledger: options.tracker, hostName: options.hostname, log },
        ...(options.inspect === undefined ? {} : { inspect: options.inspect }),
      },
      {
        ...{ command: file, args, cwd: tree.repoDir, env, signal: claim.signal },
        limits: {
          wallClockMs: command.timeoutMs,
          maxStdoutBytes: MAX_OUTPUT_BYTES,
          maxStderrBytes: MAX_OUTPUT_BYTES,
        },
      },
      {
        owner: { kind: "job", id: claim.jobId },
        expiresAt: new Date(Date.now() + command.timeoutMs + LEDGER_SLACK_MS),
      },
      async (child) => {
        const read = (line: string): void => {
          // Output is progress: without it a long suite looks like a job that hangs.
          claim.onActivity?.();
          counter.add(line);
        };
        child.onStdoutLine(read);
        child.onStderrLine(read);
        const exit = await child.exited;
        claim.signal.throwIfAborted();
        const finished = exit.launchError === undefined && killReasonOf(exit) === "none";
        const end: CommandEnd = {
          name: command.name,
          exitCode: finished ? exit.exitCode : null,
          tests: counter.total(),
        };
        log.event("claim.command", {
          command: end.name,
          exit_code: end.exitCode,
          tests: end.tests,
          duration_ms: exit.durationMs,
        });
        return end;
      },
    );
  };

  const runAll = (
    claim: Parameters<RunClaimedTest>[0],
    { setup, commands }: ClaimCommands,
  ): Promise<RunOutcome> =>
    withCleanTree(options, { ...claim, commit: claim.sha }, async (tree) => {
      const dirs = jobDirsUnder(tree.scratchDir);
      for (const dir of [dirs.home, dirs.tmp, dirs.cache]) await mkdir(dir, { recursive: true });
      const gitSafety = gitSafetyFilesUnder(tree.hostDir, options.identity);
      await mkdir(gitSafety.hooksDir, { recursive: true });
      await writeFile(gitSafety.globalConfig, "");
      const { env } = buildChildEnv({
        plan: { inherit: [], set: { CI: "true" }, strip: [] },
        auth: { mode: "api-key" },
        ...{ hostEnv: options.hostEnv, platform, dirs, gitSafety },
      });
      for (const command of setup) {
        const end = await runOne(command, tree, env, claim);
        if (end.exitCode !== 0) {
          return { kind: "infra-error", detail: `the setup command "${end.name}" failed` };
        }
      }
      const ends: CommandEnd[] = [];
      // All of them, also after a failure: the test count comes from whichever runs the tests.
      for (const command of commands) ends.push(await runOne(command, tree, env, claim));
      return judgeRun(ends);
    });

  return (claim) => {
    const commands = options.commandsFor(claim.workspace.repo);
    if (commands.commands.length === 0) {
      log.event("claim.not-run", { reason: "no-commands", repo: claim.workspace.repo.slug });
      return Promise.resolve({ kind: "not-run" });
    }
    const runs = done.get(claim.workspace) ?? new Map<string, Promise<RunOutcome>>();
    done.set(claim.workspace, runs);
    const run = runs.get(claim.sha) ?? runAll(claim, commands);
    runs.set(claim.sha, run);
    return run;
  };
}

import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import type { RepoConfig } from "../../config/types.js";
import type { Logger, TwoPhaseResourceTracker } from "../../core/types.js";
import { buildChildEnv, jobDirsUnder } from "../../runners/process/envPolicy.js";
import { gitSafetyFilesUnder } from "../../runners/process/gitSafety.js";
import { withTrackedProcess } from "../../runners/process/tracked.js";
import type { TrackedSpawnDeps } from "../../runners/process/tracked.js";
import { killReasonOf } from "../../runners/types.js";
import type { ProcessHost } from "../../runners/types.js";
import { parseDuration } from "../../util/duration.js";
import type { CleanTree } from "../../workspace/cleanTree.js";
import type { GitRunner } from "../../workspace/git.js";
import { rebuildLockfile } from "../../workspace/lockfiles.js";
import type { WorkRootLayout } from "../../workspace/paths.js";
import type {
  CommitIdentity,
  LockfileRegeneration,
  RegenerateLockfile,
} from "../../workspace/types.js";
import { toLoopLimits } from "./limits.js";

const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
const LEDGER_SLACK_MS = 3_600_000;
/** For a rule without a limit of its own; the default of `sync.lockfiles[].timeout`. */
const DEFAULT_TIMEOUT_MS = 600_000;

/** One rebuild, with the job it is done for. */
export type RebuildJob = Parameters<RegenerateLockfile>[0] & {
  readonly jobId: string;
  readonly signal: AbortSignal;
  /** Called when the command shows progress. */
  readonly onActivity?: () => void;
};

/** What {@link createLockfileRebuild} needs. */
export interface LockfileRebuildOptions {
  readonly git: GitRunner;
  readonly layout: Pick<WorkRootLayout, "root" | "jobs">;
  readonly tracker: TwoPhaseResourceTracker;
  readonly processHost: ProcessHost;
  readonly inspect?: TrackedSpawnDeps["inspect"];
  readonly hostname: string;
  /** The host's environment. The command sees only what the child allowlist lets through. */
  readonly hostEnv: Readonly<Record<string, string | undefined>>;
  readonly identity: CommitIdentity;
  readonly log: Logger;
  /** The platform the command runs on. */
  readonly platform: NodeJS.Platform;
}

/**
 * The lockfiles of a repository: those with a command (`sync.lockfiles`),
 * then every other file known to be one, for which a person is asked. The
 * first match decides.
 */
export function toLockfileRules(repo: RepoConfig): LockfileRegeneration[] {
  return [
    ...repo.sync.lockfiles.map(({ path, regenerate, timeout }) => ({
      ...{ lockfile: path, command: regenerate, timeoutMs: parseDuration(timeout) },
    })),
    ...toLoopLimits(repo).size.lockfiles.map(({ lockfile }) => ({ lockfile })),
  ];
}

/**
 * The rules with each program as the full path of the file that is started.
 * A command whose program is not in `programs` is dropped, so its lockfile
 * is left to a person before any model is asked.
 *
 * Invariant: no program is looked up later, in a directory that holds files
 * of a pull request.
 */
export function withPrograms(
  rules: readonly LockfileRegeneration[],
  programs: ReadonlyMap<string, string>,
): LockfileRegeneration[] {
  return rules.map((rule) => {
    const [name, ...args] = rule.command ?? [];
    const file = name === undefined ? undefined : programs.get(name);
    return file === undefined ? { lockfile: rule.lockfile } : { ...rule, command: [file, ...args] };
  });
}

/**
 * Builds the function that rebuilds a lockfile with the operator's command.
 *
 * Invariants:
 * - The command and its arguments come from the configuration only. Nothing
 *   from the pull request becomes part of them, and no shell is involved.
 *   A program that is not a full path is not started (`withPrograms`).
 * - It runs in a clean tree (see `rebuildLockfile`) with the agents'
 *   environment allowlist: no code-host credential, no agent key, and a home
 *   directory of its own, so no registry credential of the worker either.
 * - It has a time limit, is in the ledger before it starts, and its whole
 *   process tree is gone before this resolves.
 * - Anything but an exit code of 0 within the limit is a failure.
 *
 * The package manager reads the pull request's manifests with the account of
 * the worker. Whether it runs code from them is up to the configured command.
 */
export function createLockfileRebuild(
  options: LockfileRebuildOptions,
): (job: RebuildJob) => Promise<boolean> {
  const { log, platform } = options;

  const run = async (job: RebuildJob, tree: CleanTree, cwd: string): Promise<boolean> => {
    const [command, ...args] = job.command;
    if (command === undefined || !path.isAbsolute(command)) return false;
    const dirs = jobDirsUnder(tree.scratchDir);
    for (const dir of [dirs.home, dirs.tmp, dirs.cache]) await mkdir(dir, { recursive: true });
    const gitSafety = gitSafetyFilesUnder(tree.hostDir, options.identity);
    await mkdir(gitSafety.hooksDir, { recursive: true });
    await writeFile(gitSafety.globalConfig, "");
    const { env } = buildChildEnv({
      // The tool looks its helpers up too; Windows would try the working directory first.
      plan: { inherit: [], set: { NoDefaultCurrentDirectoryInExePath: "1" }, strip: [] },
      auth: { mode: "api-key" },
      ...{ hostEnv: options.hostEnv, platform, dirs, gitSafety },
    });
    const timeoutMs = job.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    return withTrackedProcess(
      {
        ...{ host: options.processHost, ledger: options.tracker, hostName: options.hostname, log },
        ...(options.inspect === undefined ? {} : { inspect: options.inspect }),
      },
      {
        ...{ command, args, cwd, env, signal: job.signal },
        limits: {
          wallClockMs: timeoutMs,
          maxStdoutBytes: MAX_OUTPUT_BYTES,
          maxStderrBytes: MAX_OUTPUT_BYTES,
        },
      },
      {
        owner: { kind: "job", id: job.jobId },
        expiresAt: new Date(Date.now() + timeoutMs + LEDGER_SLACK_MS),
      },
      async (child) => {
        // Without a sign of life a long rebuild looks like a job that hangs.
        const progress = (): void => job.onActivity?.();
        child.onStdoutLine(progress);
        child.onStderrLine(progress);
        const exit = await child.exited;
        job.signal.throwIfAborted();
        const finished = exit.launchError === undefined && killReasonOf(exit) === "none";
        // Its output is not logged: it is shaped by the pull request's files.
        log.event("lockfile.command", {
          ...{ finished, exit_code: exit.exitCode, duration_ms: exit.durationMs },
        });
        return finished && exit.exitCode === 0;
      },
    );
  };

  return async (job) => {
    const result = await rebuildLockfile(options, job, (tree, cwd) => run(job, tree, cwd));
    log.event("lockfile.rebuild", { thread: job.workspace.threadKey, result });
    return result === "rebuilt";
  };
}

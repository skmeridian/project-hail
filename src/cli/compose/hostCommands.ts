import { chmod, mkdir, writeFile } from "node:fs/promises";

import type { Logger, TwoPhaseResourceTracker } from "../../core/types.js";
import { buildChildEnv, jobDirsUnder } from "../../runners/process/envPolicy.js";
import { gitSafetyFilesUnder } from "../../runners/process/gitSafety.js";
import { withTrackedProcess } from "../../runners/process/tracked.js";
import type { TrackedSpawnDeps } from "../../runners/process/tracked.js";
import { killReasonOf } from "../../runners/types.js";
import type { ProcessHost } from "../../runners/types.js";
import type { CleanTree } from "../../workspace/cleanTree.js";
import type { CommitIdentity } from "../../workspace/types.js";

const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
const LEDGER_SLACK_MS = 3_600_000;

/** One command the operator configured. */
export interface HostCommand {
  readonly name: string;
  /** The executable and its arguments. Never assembled from anything a pull request holds. */
  readonly run: readonly string[];
  readonly timeoutMs: number;
}

/** What {@link commandEnv} and {@link runHostCommand} need. */
export interface HostCommandDeps {
  readonly tracker: TwoPhaseResourceTracker;
  readonly processHost: ProcessHost;
  readonly inspect?: TrackedSpawnDeps["inspect"];
  readonly hostname: string;
  /** The host's environment. A command sees only what the child allowlist lets through. */
  readonly hostEnv: Readonly<Record<string, string | undefined>>;
  readonly identity: CommitIdentity;
  readonly log: Logger;
  /** The platform the commands run on. */
  readonly platform: NodeJS.Platform;
  /** When set, the command runs as this user. Absent: the worker's own account. */
  readonly runAs?: { readonly user: string };
}

/**
 * How a command ended. Only `passed` and `failed` are the command's own
 * answer: `not-started` could not be launched, `stopped` was ended by the
 * host, for its time limit or its output.
 */
export type CommandEnd = "passed" | "failed" | "not-started" | "stopped";

/** Creates the directories of a run and returns its environment: the agents' allowlist, without an agent key. */
export async function commandEnv(
  deps: Pick<HostCommandDeps, "hostEnv" | "identity" | "platform" | "runAs">,
  tree: Pick<CleanTree, "scratchDir" | "hostDir"> & {
    readonly repoDir?: string;
    readonly checkout?: string;
  },
): Promise<Readonly<Record<string, string>>> {
  const dirs = jobDirsUnder(tree.scratchDir);
  for (const dir of [dirs.home, dirs.tmp, dirs.cache]) {
    await mkdir(dir, { recursive: true });
    if (deps.runAs !== undefined) await chmod(dir, 0o2770);
  }
  const gitSafety = gitSafetyFilesUnder(tree.hostDir, deps.identity);
  await mkdir(gitSafety.hooksDir, { recursive: true });
  await writeFile(gitSafety.globalConfig, "");
  const checkout = tree.checkout ?? tree.repoDir;
  return buildChildEnv({
    plan: { inherit: [], set: { CI: "true" }, strip: [] },
    auth: { mode: "api-key" },
    ...{ hostEnv: deps.hostEnv, platform: deps.platform, dirs, gitSafety },
    ...(deps.runAs === undefined || checkout === undefined ? {} : { safeDirectory: checkout }),
  }).env;
}

/**
 * Runs one configured command to its end, as an argument list and never
 * through a shell line. It is in the resource ledger, has a time limit, and
 * its whole process tree is gone before this settles. When it could not be
 * ended, `onLeft` was called, and the command counts as `stopped`.
 *
 * @throws when `signal` is aborted: a stopped job has no result.
 */
export function runHostCommand(
  deps: HostCommandDeps,
  command: HostCommand,
  at: {
    readonly cwd: string;
    /** The run's checkout and scratch folder: what the command leaves working there goes with it. */
    readonly ownDirs: readonly string[];
    readonly env: Readonly<Record<string, string>>;
    readonly jobId: string;
    readonly signal: AbortSignal;
    /** The event that records the run. */
    readonly event: string;
    /** Called when a process may still be alive, and may still write to its directories. */
    onLeft(this: void): void;
    /** Called for every line of output, which shows that the command is alive. */
    onLine?(line: string): void;
    /** Called with the exit code of a command that ran to its end. */
    onExit?(code: number | null): void;
  },
): Promise<CommandEnd> {
  const [file, ...args] = command.run;
  if (file === undefined) throw new TypeError(`"${command.name}" has no command`);
  const { cwd, env, signal } = at;
  return withTrackedProcess(
    {
      ...{ host: deps.processHost, ledger: deps.tracker, hostName: deps.hostname, log: deps.log },
      ...(deps.inspect === undefined ? {} : { inspect: deps.inspect }),
      onLeft: at.onLeft,
    },
    {
      ...{ command: file, args, cwd, ownDirs: at.ownDirs, env, signal },
      ...(deps.runAs === undefined ? {} : { runAs: { user: deps.runAs.user } }),
      limits: {
        wallClockMs: command.timeoutMs,
        maxStdoutBytes: MAX_OUTPUT_BYTES,
        maxStderrBytes: MAX_OUTPUT_BYTES,
      },
    },
    {
      owner: { kind: "job", id: at.jobId },
      expiresAt: new Date(Date.now() + command.timeoutMs + LEDGER_SLACK_MS),
    },
    async (child) => {
      const line = (text: string): void => at.onLine?.(text);
      child.onStdoutLine(line);
      child.onStderrLine(line);
      const exit = await child.exited;
      const left = exit.killFailed === true;
      signal.throwIfAborted();
      const finished = exit.launchError === undefined && !left && killReasonOf(exit) === "none";
      deps.log.event(at.event, {
        ...{ command: command.name, finished, exit_code: exit.exitCode },
        duration_ms: exit.durationMs,
      });
      if (exit.launchError !== undefined) return "not-started";
      if (!finished) return "stopped";
      at.onExit?.(exit.exitCode);
      return exit.exitCode === 0 ? "passed" : "failed";
    },
  );
}

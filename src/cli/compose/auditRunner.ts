import type { Logger, ResourceOwner, TwoPhaseResourceTracker } from "../../core/types.js";
import { buildChildEnv, jobDirsUnder } from "../../runners/process/envPolicy.js";
import type { GitSafetyFiles } from "../../runners/process/gitSafety.js";
import { DEFAULT_MAX_LINE_CHARS } from "../../runners/process/lineSplitter.js";
import { withTrackedProcess } from "../../runners/process/tracked.js";
import type { ProcessHost } from "../../runners/types.js";
import type { AuditCommandRunner } from "../../security/vuln/commandSource.js";

/** A longer report is not read: the scan fails. */
const MAX_REPORT_BYTES = 64 * 1024 * 1024;
/** How long the janitor leaves a process alone after its own time limit. */
const GRACE_MS = 10 * 60_000;

/** The configured program is not installed where it can be trusted. */
export class AuditProgramError extends Error {
  constructor() {
    super("the audit program was not found on this host");
    this.name = "AuditProgramError";
  }
}

/** The process boundary an {@link AuditCommandRunner} starts its commands through. */
export interface AuditProcessDeps {
  readonly host: ProcessHost;
  readonly ledger: TwoPhaseResourceTracker;
  readonly hostName: string;
  readonly inspect?: (pid: number) => Promise<{ readonly generation: string } | null>;
  readonly log: Logger;
  readonly now: () => number;
  /** The host's environment. A command gets the base allowlist of it and no credential. */
  readonly hostEnv: Readonly<Record<string, string | undefined>>;
  readonly platform: NodeJS.Platform;
  /** The full path of each configured program (`findAuditProgram`). One that is not here is not started. */
  readonly programs: ReadonlyMap<string, string>;
}

/** The job the commands run for. */
export interface AuditJob {
  readonly owner: ResourceOwner;
  /** Home, temporary and cache directories go under it. Inside a registered workspace; it exists. */
  readonly scratchDir: string;
  readonly gitSafety: GitSafetyFiles;
  readonly signal: AbortSignal;
  /** Called when a command could not be ended and may still write to its directories. */
  onLeft(this: void): void;
}

/**
 * Runs audit commands as tracked child processes.
 *
 * Invariants: only a program that was found outside every checkout before
 * any pull request was looked at; an argument array and no shell; an allowlisted environment
 * without any credential; the whole process tree is gone, and its ledger row
 * released, before a result is returned, or `onLeft` was called; a report past the size limit, a
 * program that cannot be started and one that was killed all have a null
 * exit code, which no source accepts as a report. The output is untrusted
 * and is never logged.
 */
export function createAuditRunner(deps: AuditProcessDeps, job: AuditJob): AuditCommandRunner {
  return {
    async run(argv, { cwd, timeoutMs }) {
      const [name = "", ...args] = argv;
      const command = deps.programs.get(name);
      if (command === undefined) throw new AuditProgramError();
      const { env } = buildChildEnv({
        plan: {
          inherit: [],
          strip: [],
          set: {
            // Neither a download prompt nor a switch to another version of the package manager.
            COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
            npm_config_manage_package_manager_versions: "false",
            npm_config_update_notifier: "false",
            // On Windows a batch file, as most tools start with, otherwise looks for `node` in the scanned tree first.
            NoDefaultCurrentDirectoryInExePath: "1",
          },
        },
        auth: { mode: "subscription" },
        hostEnv: deps.hostEnv,
        platform: deps.platform,
        dirs: jobDirsUnder(job.scratchDir),
        gitSafety: job.gitSafety,
      });
      return withTrackedProcess(
        {
          ...{ host: deps.host, ledger: deps.ledger, hostName: deps.hostName, log: deps.log },
          ...(deps.inspect === undefined ? {} : { inspect: deps.inspect }),
          now: deps.now,
          onLeft: job.onLeft,
        },
        {
          ...{ command, args, cwd, env },
          limits: {
            wallClockMs: timeoutMs,
            maxStdoutBytes: MAX_REPORT_BYTES,
            maxStderrBytes: 1024 * 1024,
          },
          signal: job.signal,
        },
        { owner: job.owner, expiresAt: new Date(deps.now() + timeoutMs + GRACE_MS) },
        async (child) => {
          const parts: string[] = [];
          child.onStdoutLine((line) => {
            // A piece of exactly the limit is a part of a longer line, not a line.
            parts.push(line, line.length === DEFAULT_MAX_LINE_CHARS ? "" : "\n");
          });
          child.onStderrLine(() => undefined);
          const exit = await child.exited;
          const left = exit.killFailed === true;
          job.signal.throwIfAborted();
          const whole = exit.launchError === undefined && !exit.stdoutTruncated && !left;
          deps.log.event("scan.command", {
            exitCode: exit.exitCode,
            durationMs: exit.durationMs,
            timedOut: exit.timedOut,
            started: exit.launchError === undefined,
            truncated: exit.stdoutTruncated,
          });
          return {
            exitCode: whole ? exit.exitCode : null,
            stdout: whole ? parts.join("") : "",
            timedOut: exit.timedOut,
          };
        },
      );
    },
  };
}

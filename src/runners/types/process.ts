import type { Runner } from "./runner.js";
import type { RunRequest, RunResult } from "./run.js";

/** Limits the process host enforces on a child. */
export interface ProcessLimits {
  /** Kill the tree after this long. */
  readonly wallClockMs?: number;
  /** Kill the tree after this long without output and without a child of the process working. */
  readonly idleMs?: number;
  /** After `markFinal`, kill the tree once silent for this long; the run still completes. */
  readonly postFinalMs?: number;
  /** Stop capturing stdout past this many bytes (the process keeps running; the capture is marked truncated). */
  readonly maxStdoutBytes?: number;
  /** The same cap for stderr; a chatty child must not exhaust memory or disk through either stream. */
  readonly maxStderrBytes?: number;
  /** Cap on the final answer (and on a result file) the host will read. Past it the result is rejected, not truncated into validity. */
  readonly maxFinalMessageBytes?: number;
}

/**
 * The one reason a child was killed, or `none` when it exited by itself.
 * A single value, so two reasons can never be claimed at once.
 */
export type KillReason = "none" | "timeout" | "idle" | "post-final" | "aborted";

/** What to start. */
export interface SpawnSpec {
  readonly command: string;
  /** An argument array. The host never builds a shell command line from it. */
  readonly args: readonly string[];
  readonly cwd: string;
  /**
   * Further directories that belong to this job alone, such as its home and
   * temporary folder. What still works in one of them when the child ended is
   * a leftover of it, as in `cwd`.
   */
  readonly ownDirs?: readonly string[];
  /** The complete child environment. Nothing else is inherited. */
  readonly env: Readonly<Record<string, string>>;
  /** Written to stdin, which is then closed. Undefined closes stdin at once. */
  readonly stdin?: string;
  readonly limits?: ProcessLimits;
  /** Aborting kills the whole tree. */
  readonly signal?: AbortSignal;
  /** Called when children of the process were seen working: a sign of life without output. */
  readonly onWork?: () => void;
  /**
   * When the tool call that is open longest began (epoch milliseconds), or null.
   * Asked only where the system does not say whether the children work.
   */
  readonly openCallSince?: () => number | null;
  /**
   * Start the command as this Linux user, through `sudo -n -u` and Hail's
   * launcher. The environment travels on the control pipe, not in the
   * argument list. Absent: the command runs as the worker.
   */
  readonly runAs?: {
    readonly user: string;
    /** Replaces `process.execPath`. Tests only. */
    readonly node?: string;
    /** Replaces the shipped launcher. Tests only. */
    readonly launcher?: string;
    /** Replaces `sudo`. Tests only. */
    readonly sudo?: string;
  };
}

/** One process of a tree, for a person to read. Never its command line, which can hold anything. */
export interface ProcessNote {
  readonly name: string;
  /** The processor time it had used, or null when the system would not say. */
  readonly cpuMs: number | null;
  /** Zero for the started process, one for its children, and so on. */
  readonly depth: number;
}

/**
 * How a child ended. `killReason` is the authority; the four boolean flags
 * are deprecated mirrors of it kept for contract v1 readers (at most one is
 * true, and it agrees with `killReason`).
 */
export interface ProcessExit {
  readonly exitCode: number | null;
  readonly durationMs: number;
  readonly timedOut: boolean;
  readonly idleKilled: boolean;
  readonly postFinalKilled: boolean;
  readonly aborted: boolean;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated?: boolean;
  /** Why the tree was killed. Optional only for contract v1 hosts; see {@link killReasonOf}. */
  readonly killReason?: KillReason;
  /** For a tree that was killed for its silence: what ran in it at the last look before that. */
  readonly processes?: readonly ProcessNote[];
  /** Set when the process could not be started at all. */
  readonly launchError?: string;
  /**
   * True when the process was still running after every attempt to kill it
   * and the host stopped waiting. It has not ended; whoever tracks it must
   * keep its record so that the janitor tries again.
   */
  readonly killFailed?: true;
}

/** The kill reason of an exit, read from `killReason` or, for a v1 host, from the flags. Pure. */
export function killReasonOf(
  exit: Pick<ProcessExit, "killReason" | "timedOut" | "idleKilled" | "postFinalKilled" | "aborted">,
): KillReason {
  if (exit.killReason !== undefined) return exit.killReason;
  if (exit.timedOut) return "timeout";
  if (exit.idleKilled) return "idle";
  if (exit.postFinalKilled) return "post-final";
  return exit.aborted ? "aborted" : "none";
}

/** A running child. */
export interface SpawnedProcess {
  /** Undefined when the spawn failed; `exited` then resolves with `launchError`. */
  readonly pid: number | undefined;
  /**
   * Registers a listener for complete stdout lines, without line endings (LF
   * and CRLF both handled). The first listener is given at once what the child
   * printed before it, so a caller may do other work after the spawn.
   */
  onStdoutLine(listener: (line: string) => void): void;
  onStderrLine(listener: (line: string) => void): void;
  /** Tells the host the agent gave its final answer, arming the post-final watchdog. */
  markFinal(): void;
  /** Kills the whole process tree. Idempotent. Resolves when `exited` does: check `killFailed` there. */
  kill(): Promise<void>;
  /**
   * Resolves once, after the process ended and its output was flushed, or,
   * with `killFailed`, when it could not be killed in a bounded time. Never rejects.
   */
  readonly exited: Promise<ProcessExit>;
}

/**
 * The process boundary. It hides the differences between operating systems:
 * script shims that are not native executables, and killing a whole process
 * tree rather than one process. Callers never call a child's own `kill` and
 * assume the tree is gone.
 */
export interface ProcessHost {
  spawn(spec: SpawnSpec): SpawnedProcess;
  /** Kills a process tree by root pid (used by the orphan sweep). Resolves false when it did not exist. */
  killTree(pid: number): Promise<boolean>;
  /** True while a process with this pid exists on this host. */
  isAlive(pid: number): boolean;
}

/**
 * Runs one agent to completion: plan, spawn (or call in-process), parse,
 * classify, account. The single entry point pipeline handlers use, and the
 * seam where tests substitute a scripted agent. It never throws for a failed
 * run; the failure is in the result.
 */
export interface AgentExecutor {
  run(runner: Runner, request: RunRequest): Promise<RunResult>;
}

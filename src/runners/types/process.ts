import type { Runner } from "./runner.js";
import type { RunRequest, RunResult } from "./run.js";

/** Limits the process host enforces on a child. */
export interface ProcessLimits {
  /** Kill the tree after this long. */
  readonly wallClockMs?: number;
  /** Kill the tree after this long without any output. */
  readonly idleMs?: number;
  /** After `markFinal`, kill the tree once silent for this long; the run still completes. */
  readonly postFinalMs?: number;
  /** Stop capturing stdout past this many bytes (the process keeps running; the capture is marked truncated). */
  readonly maxStdoutBytes?: number;
}

/** What to start. */
export interface SpawnSpec {
  readonly command: string;
  /** An argument array. The host never builds a shell command line from it. */
  readonly args: readonly string[];
  readonly cwd: string;
  /** The complete child environment. Nothing else is inherited. */
  readonly env: Readonly<Record<string, string>>;
  /** Written to stdin, which is then closed. Undefined closes stdin at once. */
  readonly stdin?: string;
  readonly limits?: ProcessLimits;
  /** Aborting kills the whole tree. */
  readonly signal?: AbortSignal;
}

/** How a child ended. Exactly one of the kill flags explains a kill; all false means it exited by itself. */
export interface ProcessExit {
  readonly exitCode: number | null;
  readonly durationMs: number;
  readonly timedOut: boolean;
  readonly idleKilled: boolean;
  readonly postFinalKilled: boolean;
  readonly aborted: boolean;
  readonly stdoutTruncated: boolean;
  /** Set when the process could not be started at all. */
  readonly launchError?: string;
}

/** A running child. */
export interface SpawnedProcess {
  /** Undefined when the spawn failed; `exited` then resolves with `launchError`. */
  readonly pid: number | undefined;
  /** Registers a listener for complete stdout lines, without line endings (LF and CRLF both handled). */
  onStdoutLine(listener: (line: string) => void): void;
  onStderrLine(listener: (line: string) => void): void;
  /** Tells the host the agent gave its final answer, arming the post-final watchdog. */
  markFinal(): void;
  /** Kills the whole process tree. Idempotent. Resolves when the tree is gone. */
  kill(): Promise<void>;
  /** Resolves once, after the process ended and its output was flushed. Never rejects. */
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

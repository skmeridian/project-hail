import type { Clock, Logger, PreservedWork } from "../../core/types.js";
import type { FailureVerdict, ProcessHost, RunRequest, RunResult } from "../types.js";
import type { LoopLimits } from "./loopGuard.js";
import type { ScratchFs } from "./scratchFs.js";
import type { ProcessLedger } from "./tracked.js";

/**
 * Request fields the executor understands beyond the shared contract. They
 * are declared here until the contract carries them; a plain `RunRequest`
 * works and gets the defaults.
 */
export interface RunRequestExtras {
  /**
   * The file the agent writes its result to. Default: `hail-result.txt` in
   * the scratch directory. The file, when present after the run, IS the
   * final answer; what the agent printed is only a fallback.
   */
  readonly resultPath?: string;
  /** Loop limits for this run, over the executor's defaults. */
  readonly loop?: LoopLimits;
}

/** A run request as the executor reads it. */
export type HostRunRequest = RunRequest & RunRequestExtras;

/** Why a run was cut short. */
export type InterruptReason = "timeout" | "idle" | "aborted" | "loop" | "usage-exhausted";

/** What the preserved-work hook is told. */
export interface InterruptedRun {
  readonly request: RunRequest;
  /** The runner id. */
  readonly runner: string;
  readonly reason: InterruptReason;
}

/**
 * Captures a workspace's uncommitted and unpushed work after a run was cut
 * short, so paid work is never lost. Called after the process tree is gone
 * (nothing is still writing). Returns the record, or undefined when there
 * was nothing to keep. A failure here is logged and never fails the run.
 */
export type PreserveWork = (run: InterruptedRun) => Promise<PreservedWork | undefined>;

/** Limits the executor applies to every run. */
export interface ExecutorLimits {
  /** Kill a run this long after its final answer if it stays silent. Default 2 minutes. */
  readonly postFinalMs?: number;
  /** Stop reading stdout past this many bytes. Default 64 MiB. */
  readonly maxStdoutBytes?: number;
  /** How much of each output stream is kept in memory for the adapter (the tail). Default 4 MiB of characters. */
  readonly maxCaptureChars?: number;
  /** Size cap of one transcript. */
  readonly transcriptMaxBytes?: number;
  readonly loop?: LoopLimits;
  /** How long past its wall-clock limit a process row stays before the janitor may remove it. Default 1 hour. */
  readonly ledgerSlackMs?: number;
}

/** Everything the executor needs from outside. */
export interface ExecutorDeps {
  readonly host: ProcessHost;
  readonly ledger: ProcessLedger;
  /** This host's name, as the ledger records it. */
  readonly hostName: string;
  readonly clock: Pick<Clock, "now" | "setTimer">;
  readonly log: Logger;
  /** The host's environment. Injected; only allowlisted names ever reach a child. */
  readonly hostEnv: Readonly<Record<string, string | undefined>>;
  readonly fs: ScratchFs;
  readonly platform?: NodeJS.Platform;
  readonly limits?: ExecutorLimits;
  /** The HTTP boundary handed to in-process runners. Default: the global `fetch`. */
  readonly fetch?: typeof fetch;
  readonly preserveWork?: PreserveWork;
}

/** The facts a run ended with, before they are folded into a {@link RunResult}. */
export interface RunEnding {
  readonly ok: boolean;
  readonly failure: FailureVerdict;
  readonly exitCode: number | null;
  readonly finalMessage: string;
  readonly durationMs: number;
  readonly timedOut: boolean;
  readonly idleKilled: boolean;
  readonly postFinalKilled: boolean;
  /** Set when the run was cut short in a way that may have left work behind. */
  readonly interrupted?: InterruptReason;
}

/** Re-exported so callers of the executor need one import. */
export type { RunResult };

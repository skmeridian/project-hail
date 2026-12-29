import type {
  AgentRunStore,
  Clock,
  Logger,
  PreservedWork,
  TwoPhaseResourceTracker,
} from "../../core/types.js";
import type {
  AgentEvent,
  FailureVerdict,
  ModelClient,
  ProcessHost,
  ProcessNote,
  RunRequest,
  RunResult,
  Runner,
} from "../types.js";
import type { AgentGitIdentity } from "./gitSafety.js";
import type { LoopLimits } from "./loopGuard.js";
import type { ScratchFs } from "./scratchFs.js";

/**
 * Request fields the executor understands beyond the shared contract. They
 * are declared here until the contract carries them; a plain `RunRequest`
 * works and gets the defaults.
 */
export interface RunRequestExtras {
  /** Loop limits for this run, over the executor's defaults. */
  readonly loop?: LoopLimits;
  /**
   * The nonce on this run's result-block marker lines. MANDATORY: a request
   * without a well-formed one (16 to 64 letters, digits, `_` or `-`; shorter ones can be guessed) is
   * refused before anything is started, so no run can produce a result block
   * that text quoted into the prompt could have forged. It is optional in
   * the type only because the shared `RunRequest` does not carry it yet.
   */
  readonly resultNonce?: string;
  /**
   * Directories the agent can write to besides `scratchDir` and `cwd`: the
   * workspace's agent directory, above the checkout. The host-only directory
   * of the git safety files must be outside all of them.
   */
  readonly agentWritableDirs?: readonly string[];
  /** Called with every event of the run, after it is in the log. */
  readonly onEvent?: (event: AgentEvent) => void;
  /** When the tool call that is open longest began (epoch milliseconds), or null. */
  readonly openCallSince?: () => number | null;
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
  /** The same cap for stderr. Default 16 MiB. */
  readonly maxStderrBytes?: number;
  /** Largest final answer (or result file) accepted. A larger one is rejected, never cut into validity. Default 1 MiB. */
  readonly maxFinalMessageBytes?: number;
  /** How long reading the result file may take. Default 10 seconds. */
  readonly resultReadTimeoutMs?: number;
  /** How much of each output stream is kept in memory for the adapter (the tail). Default 4 MiB of characters. */
  readonly maxCaptureChars?: number;
  readonly loop?: LoopLimits;
  /** How long past its wall-clock limit a process row stays before the janitor may remove it. Default 1 hour. */
  readonly ledgerSlackMs?: number;
}

/** What is free on the host, in bytes; null where it could not be read. */
export interface FreeSpace {
  readonly disk: number | null;
  readonly memory: number | null;
}

/** Everything the executor needs from outside. */
export interface ExecutorDeps {
  readonly host: ProcessHost;
  readonly ledger: TwoPhaseResourceTracker;
  /**
   * The agent-run rows. The caller records the row (`start`) and passes its
   * id as `RunRequest.runId`; the executor starts nothing unless that row is
   * live, records the pid and activity on it, and ends it.
   */
  readonly runs: Pick<AgentRunStore, "touch" | "finish">;
  /**
   * Reads a live process's generation, for the ledger row: pass the
   * `inspect` of the same `createProcessControl` the janitor's process
   * remover uses, so both compare the same value. Without it the host's
   * clock is used, which that remover cannot match.
   */
  readonly inspectProcess?: (pid: number) => Promise<{ readonly generation: string } | null>;
  /** This host's name, as the ledger records it. */
  readonly hostName: string;
  readonly clock: Pick<Clock, "now" | "setTimer">;
  readonly log: Logger;
  /** The host's environment. Injected; only allowlisted names ever reach a child. */
  readonly hostEnv: Readonly<Record<string, string | undefined>>;
  readonly fs: ScratchFs;
  /**
   * A directory only the host writes to. REQUIRED for CLI runs: each run's
   * empty git hooks directory and empty git configuration file are made in
   * a directory of its own under it (registered in the ledger, removed when
   * the run ends). A run is refused when this is missing, or lies inside the
   * agent's scratch directory, checkout or workspace directory.
   */
  readonly hostScratchRoot?: string;
  /**
   * The output of `git --version` on this host, probed by the caller.
   * REQUIRED for CLI runs: a run is refused when it is missing, unreadable
   * or older than the git safety block needs. The executor starts no probe.
   */
  readonly gitVersion?: string;
  /** The bot identity agent commits are made as. REQUIRED for CLI runs. */
  readonly agentGitIdentity?: AgentGitIdentity;
  /**
   * The directory transcripts are kept under. When set, a request's
   * `transcriptPath` must be inside it and no directory from it down to the
   * transcript may be a link. Without it only the transcript's own directory
   * and the file itself are checked.
   */
  readonly transcriptRoot?: string;
  /** Removes the host's known credentials from a transcript line, whatever their shape. */
  readonly scrub: (text: string) => string;
  /** Size cap of one transcript. */
  readonly transcriptMaxBytes: number;
  /** Reads what is free on this host, for the first and the last line of a transcript. */
  readonly freeSpace: () => Promise<FreeSpace>;
  readonly platform?: NodeJS.Platform;
  /**
   * Run the child as this Linux user. `home` is that account's sign-in
   * directory (subscription mode only). Absent: the worker's own account.
   */
  readonly runAs?: { readonly user: string; readonly home?: string };
  readonly limits?: ExecutorLimits;
  /** The HTTP boundary handed to in-process runners. Default: the global `fetch`. */
  readonly fetch?: typeof fetch;
  readonly preserveWork?: PreserveWork;
  /**
   * Builds the endpoint-pinned model client for an in-process run. The
   * composition code knows the configured endpoint and credential; the
   * executor only hands the client on. Without it a runner gets no `model`.
   */
  readonly modelClientFor?: (runner: Runner, request: RunRequest) => ModelClient | undefined;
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
  /** True when the process was still there after every attempt to end it. */
  readonly processLeft?: true;
  /** The result file the run was told to write, when there was one. */
  readonly resultPath?: string;
  /** See `RunResult.answeredApart`. */
  readonly answeredApart?: true;
  /** True when the final answer was larger than the limit and was cut (and the run therefore failed). */
  readonly finalMessageTruncated?: boolean;
  /** Set when the run was cut short in a way that may have left work behind. */
  readonly interrupted?: InterruptReason;
  /** The processes of a run the host ended for its silence, as they were before that. */
  readonly processes?: readonly ProcessNote[];
}

/** Re-exported so callers of the executor need one import. */
export type { RunResult };

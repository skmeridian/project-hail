import type { PreservedWork, UsageAmount } from "../../core/types.js";
import type { RunnerAuth } from "./auth.js";

/**
 * What a role is allowed to do. Roles map to profiles in configuration;
 * adapters map profiles to their own flags. No profile includes pushing or
 * any code-host access: the host performs every privileged action.
 */
export type CapabilityProfile =
  /** Read files and run read-only commands. No edits. */
  | "read-only"
  /** Edit files and run commands inside the workspace. Commits stay local. */
  | "workspace-write";

/**
 * How strongly a runner can enforce a profile on this host, strongest first:
 * `sandboxed` (the operating system prevents violations), `tool-policy` (the
 * agent's tool layer refuses them), `prompt-only` (the agent is merely told).
 *
 * What each level isolates:
 * - `sandboxed`: file writes outside the workspace and scratch directory,
 *   and network access beyond the model endpoint, are blocked by the
 *   operating system or a container whatever the agent attempts.
 * - `tool-policy`: the agent's own tools refuse edits and commands outside
 *   the profile, but a command the policy allows runs with the child's full
 *   file and network access. It isolates against mistakes, not against a
 *   determined prompt injection.
 * - `prompt-only`: nothing is isolated. Only the credential-starved
 *   environment and the host's checks before every push stand between the
 *   agent and harm.
 *
 * At every level the child has no code-host credential and the host verifies
 * the result; the level only says how much is prevented rather than detected.
 */
export type Enforcement = "sandboxed" | "tool-policy" | "prompt-only";

/**
 * Whether an agent can read files of the worker's user outside its checkout.
 * `no` only where that was seen to be refused, `unknown` wherever nobody has
 * looked. It is not part of {@link Enforcement}, which is about writing.
 */
export type ReadsOutside = "no" | "yes" | "unknown";

/** Rank of each enforcement level; higher is stronger. Used to compare against a role's minimum. */
export const ENFORCEMENT_RANK: Readonly<Record<Enforcement, number>> = {
  "prompt-only": 0,
  "tool-policy": 1,
  sandboxed: 2,
};

/** True when `actual` is at least as strong as `required`. */
export function satisfiesEnforcement(actual: Enforcement, required: Enforcement): boolean {
  return ENFORCEMENT_RANK[actual] >= ENFORCEMENT_RANK[required];
}

/** One request to run an agent. Built by the host; the prompt already has untrusted text quoted. */
export interface RunRequest {
  /** The agent run id (the `agent_run` row), used for the ledger, the transcript and usage. */
  readonly runId: string;
  /** The job the run belongs to, for its log. */
  readonly jobId?: string;
  readonly threadKey: string;
  /** Free-form role id from configuration, such as `review` or `fix`. */
  readonly role: string;
  readonly profile: CapabilityProfile;
  /**
   * The workspace root the agent is started in. How firmly it is confined to
   * it depends on the runner's {@link Enforcement} for the profile:
   * `sandboxed` prevents writes outside the workspace and scratch directory;
   * `tool-policy` makes the agent's own tools refuse them but does not
   * confine commands it is allowed to run; `prompt-only` confines nothing.
   * The host therefore never relies on the agent having stayed here: it
   * inspects the resulting commits and applies its checks before any push.
   */
  readonly cwd: string;
  /**
   * The ledger's row of the workspace `cwd` is in. The process is registered
   * as depending on it, so the workspace is not removed before the process is
   * gone. Every run in a checkout names it.
   */
  readonly workspaceId?: string;
  readonly prompt: string;
  /** Resolved by the host from configuration. Model ids are never hard-coded. */
  readonly model?: string;
  /** Effort tier on the shared ladder `low | medium | high | max`; adapters map it. */
  readonly effort?: string;
  readonly auth: RunnerAuth;
  /** Wall-clock limit for the whole run. */
  readonly timeoutMs: number;
  /** Kill the run after this long without output. Omitted: no idle watchdog. */
  readonly idleTimeoutMs?: number;
  /** Upper bound on output tokens for runners that can enforce one. */
  readonly maxOutputTokens?: number;
  /** A per-run directory the agent may read and write; registered in the resource ledger by the host. */
  readonly scratchDir: string;
  readonly transcriptPath?: string;
  /** Work preserved from an interrupted earlier run, which this run may apply. */
  readonly priorWork?: PreservedWork;
  /** Called on every sign of life, to feed the job's activity heartbeat. */
  readonly onActivity?: () => void;
  /**
   * Called when a process of the run could not be ended, before the run
   * returns or throws. It may still write to the checkout, so that must not be
   * removed. `RunResult.processLeft` says the same for a run that returns.
   */
  readonly onProcessLeft?: () => void;
  readonly signal?: AbortSignal;
  /**
   * The head commit the run was planned on. Before the host pushes anything
   * the run produced, it verifies that the new head descends from this commit
   * and that the remote head is still this commit (or applies the configured
   * policy for a moved head). Required for every run in a checkout; optional
   * in the type only for compatibility with contract v1.
   */
  readonly headSha?: string;
  /** The base commit the run was planned on; the diff handed to the agent is `baseSha...headSha`. */
  readonly baseSha?: string;
  /**
   * A file inside `scratchDir` where the agent writes its structured result.
   * The file is the authoritative channel: it survives a detached run and a
   * cut-off stream. The result block in the final message is a convenience
   * and is used only when no file was requested or written.
   */
  readonly resultPath?: string;
}

/** What an adapter reports about tokens and cost. Every field is optional; absent means "not reported". */
export interface UsageReport {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cachedInputTokens?: number;
  readonly costUsd?: number;
  readonly turns?: number;
}

/** A normalised event from an agent's output stream. */
export type AgentEvent =
  | { readonly kind: "init"; readonly model?: string }
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "thinking"; readonly text: string }
  | { readonly kind: "tool"; readonly id?: string; readonly name: string; readonly input?: unknown }
  | {
      readonly kind: "tool-result";
      readonly id?: string;
      /** The tool, for an agent that reports some calls only when they have ended. */
      readonly name?: string;
      readonly ok?: boolean;
      /** The exit code of the command the tool ran, when the agent reports it. */
      readonly exitCode?: number;
      readonly output?: unknown;
    }
  | ({ readonly kind: "usage" } & UsageReport)
  /** The agent's final-answer signal. After it, a silent process is killed and the run completes. */
  | { readonly kind: "final"; readonly text?: string; readonly isError?: boolean }
  | { readonly kind: "raw"; readonly stream: "stdout" | "stderr"; readonly line: string };

/**
 * Why a run was not ok.
 *
 * - `usage-exhausted`: the subscription window or the credits are gone. Exhaustion policy applies.
 * - `capacity`: the provider is overloaded, or a local model is not loaded. Transient; never exhaustion.
 * - `auth`: signed out, or the key was rejected.
 * - `outdated`: the CLI must be upgraded.
 * - `launch`: the process never started. Transient.
 * - `failed`: an ordinary failed run.
 */
export type FailureClass =
  "none" | "usage-exhausted" | "capacity" | "auth" | "outdated" | "launch" | "failed";

/** A classified failure, with what the provider said about when to come back. */
export interface FailureVerdict {
  readonly class: FailureClass;
  /** For the log. It can hold text the program printed, so it never goes into a notice. */
  readonly detail?: string;
  /** The adapter's own fixed sentence about this failure. A notice may show it. */
  readonly advice?: string;
  /** The provider's stated reset time, when one could be read. */
  readonly resetAt?: Date;
  /** The reply was lost or broke off, so what the model did for it is not known. */
  readonly replyLost?: true;
}

/**
 * The result of one run. `ok` means the agent ran to its final answer; it
 * says nothing about the answer's content. A verdict comes only from the
 * structured result (the file at `resultPath` when one was requested,
 * otherwise the block inside `finalMessage`), never from `ok` or `exitCode`.
 */
export interface RunResult {
  readonly runId: string;
  readonly runner: string;
  readonly role: string;
  readonly profile: CapabilityProfile;
  readonly model: string | null;
  readonly ok: boolean;
  readonly failure: FailureVerdict;
  readonly exitCode: number | null;
  /** The agent's final answer; empty when there was none. Untrusted text. */
  readonly finalMessage: string;
  readonly durationMs: number;
  readonly transcriptPath?: string;
  readonly timedOut: boolean;
  readonly idleKilled: boolean;
  /** Killed for being silent after its final answer; the run still counts as complete. */
  readonly postFinalKilled: boolean;
  /** Always present: reported figures, or an estimate marked `estimated: true`. */
  readonly usage: UsageAmount;
  /**
   * True when the agent's process could not be ended. It may still write to
   * the checkout, so nothing may be taken over from there.
   */
  readonly processLeft?: true;
  /** Set when the run was interrupted and the host captured its uncommitted work. */
  readonly preservedWork?: PreservedWork;
  /** The result file the run was asked to write, echoed from {@link RunRequest.resultPath}. Its content is untrusted. */
  readonly resultPath?: string;
  /** Echoed from {@link RunRequest.headSha}, so a result is never applied to a different head than it was planned on. */
  readonly headSha?: string;
  /**
   * True when it is certain that the model never started: the process was not
   * started, or the provider refused before any output (a usage limit, an
   * overload, a rejected login). Absent whenever there is any doubt.
   */
  readonly neverStarted?: true;
  /**
   * True when the final answer came from a turn that was not given the task,
   * only an earlier answer nobody could read. Such an answer can report what
   * was found, but it cannot vouch for anything.
   */
  readonly answeredApart?: true;
  /** True when the final answer exceeded the size cap and was cut. A cut answer has no valid result block. */
  readonly finalMessageTruncated?: boolean;
}

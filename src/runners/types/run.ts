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
 */
export type Enforcement = "sandboxed" | "tool-policy" | "prompt-only";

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
  readonly threadKey: string;
  /** Free-form role id from configuration, such as `review` or `fix`. */
  readonly role: string;
  readonly profile: CapabilityProfile;
  /** The workspace root. The agent works here and nowhere else. */
  readonly cwd: string;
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
  readonly signal?: AbortSignal;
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
      readonly ok?: boolean;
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
  readonly detail?: string;
  /** The provider's stated reset time, when one could be read. */
  readonly resetAt?: Date;
}

/**
 * The result of one run. `ok` means the agent ran to its final answer; it
 * says nothing about the answer's content. A verdict comes only from the
 * structured result block inside `finalMessage`, never from `ok` or `exitCode`.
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
  /** Set when the run was interrupted and the host captured its uncommitted work. */
  readonly preservedWork?: PreservedWork;
}

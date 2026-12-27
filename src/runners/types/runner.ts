import type { TriedOn } from "../readsOutside.js";
import type { AuthMode, ChildEnvPlan } from "./auth.js";
import type {
  AgentEvent,
  CapabilityProfile,
  Enforcement,
  ReadsOutside,
  FailureVerdict,
  RunRequest,
  UsageReport,
} from "./run.js";

/** Everything the host needs to start a CLI agent. Produced by a pure function of the request. */
export interface LaunchPlan {
  readonly command: string;
  /** Passed as an argument array. Never joined into a shell command line. */
  readonly args: readonly string[];
  /** Delivered on stdin, which is then closed. Undefined closes stdin at once. */
  readonly stdin?: string;
  /** Files written under the scratch directory before the spawn (paths are relative to it). */
  readonly files?: readonly { readonly path: string; readonly content: string }[];
  /** The child environment, derived from the request's auth mode. */
  readonly env: ChildEnvPlan;
  /** Scratch-relative paths the adapter wants removed afterwards, beyond the scratch directory itself. */
  readonly cleanup?: readonly string[];
}

/** How a process ended, plus access to files the plan said the agent would write. */
export interface ExitInfo {
  readonly exitCode: number | null;
  /** Captured output, bounded by the process host. */
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs: number;
  readonly timedOut: boolean;
  readonly idleKilled: boolean;
  readonly postFinalKilled: boolean;
  /** Reads a scratch-relative file, or null when it does not exist. */
  readFile(path: string): string | null;
}

/** Turns one run's output into events and a final answer. One parser per run; it may keep state. */
export interface StreamParser {
  /** One line of stdout, without its line ending (LF and CRLF are both stripped by the host). */
  onStdout(line: string): AgentEvent[];
  onStderr(line: string): AgentEvent[];
  /** Called once after exit. An empty `finalMessage` means the agent gave no final answer. */
  finish(exit: ExitInfo): { finalMessage: string; events?: AgentEvent[] };
}

/** Result of a cheap health probe. */
export interface ProbeResult {
  readonly ok: boolean;
  readonly version?: string;
  readonly detail?: string;
}

/** The commands with which a person signs a CLI in again. Shown, never run. */
export interface SignInHelp {
  readonly command: string;
  /** Makes a new token, for a CLI whose sign-in may come from a variable. */
  readonly tokenCommand?: string;
}

/** What every runner declares, whichever family it belongs to. */
export interface RunnerInfo {
  /** The runner id from configuration. */
  readonly id: string;
  /** Profiles this runner offers and how strongly each is enforced on this host. */
  readonly profiles: Readonly<Partial<Record<CapabilityProfile, Enforcement>>>;
  /** Whether it can read outside its checkout, per profile. Absent: `unknown`. */
  readonly readsOutside?: Readonly<Partial<Record<CapabilityProfile, ReadsOutside>>>;
  /** Where a `no` was tried; see `readsOutsideHere`. Absent: it holds wherever Hail runs. */
  readonly refusalTriedOn?: Readonly<Partial<Record<CapabilityProfile, TriedOn>>>;
  /** Auth modes this runner supports. */
  readonly authModes: readonly AuthMode[];
  /** Defaults from configuration; a request's own values win. */
  readonly defaults: { readonly model?: string; readonly effort?: string };
  /** True for a local endpoint: no usage breaker applies and "not loaded" is transient. */
  readonly local: boolean;
  /**
   * Auth modes in which this runner reads configuration or environment files
   * from the repository checkout and cannot be stopped from doing so. A pull
   * request controls those files, so such a runner must not be used, in that
   * mode, for a pull request whose content is not trusted (a fork, an author
   * off the allowlist). Absent or empty: no such mode. Assignment enforces it.
   */
  readonly requiresTrustedRepoConfig?: readonly AuthMode[];
  /** How a person signs in again, for the auth modes in which that is what a refused run needs. */
  readonly signIn?: Readonly<Partial<Record<AuthMode, SignInHelp>>>;
  /** Cheap health check used by `hail doctor` and by breaker re-probes. Starts no agent session. */
  probe?(): Promise<ProbeResult>;
}

/**
 * A CLI adapter. It is pure: it plans a launch and parses output, and the host
 * owns the process (spawn, timers, tree kill, transcript, classification
 * plumbing). An adapter never spawns anything itself.
 */
export interface AgentRunner extends RunnerInfo {
  readonly family: "cli";
  /**
   * Whether `git` commands the agent starts may run the repository's hooks:
   * `off` (the default when absent) or `repo`. Hooks are programs the pull
   * request can write, so the host honours `repo` only for a profile this
   * runner enforces as `sandboxed`, and treats it as `off` otherwise.
   */
  readonly agentGitHooks?: "off" | "repo";
  /** Pure. Throws when the profile or the auth mode is not offered. */
  plan(request: RunRequest): LaunchPlan;
  /** A fresh parser for one run. */
  parser(request: RunRequest, plan: LaunchPlan): StreamParser;
  /** Pure. Called only for a run that was not ok. */
  classify(exit: ExitInfo): FailureVerdict;
}

/** A response from the configured model endpoint. */
export interface ModelResponse {
  readonly status: number;
  /** Header names in lower case. */
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

/**
 * The only network door an in-process runner has. The host builds it for one
 * run: it is pinned to the configured endpoint (a path may not leave it, and
 * redirects off it are refused), and the host attaches the credential itself,
 * so the runner's code never sees a key and cannot reach any other address.
 */
export interface ModelClient {
  /** The configured endpoint origin and base path, for logs. */
  readonly endpoint: string;
  /** Sends a JSON body to a path under the endpoint. Rejects on a network failure. */
  post(
    path: string,
    body: unknown,
    options?: {
      readonly signal?: AbortSignal;
      /**
       * Protocol headers of the request, such as the API version, by
       * lowercase name. Never a credential: the host adds that itself, over
       * anything given here.
       */
      readonly headers?: Readonly<Record<string, string>>;
    },
  ): Promise<ModelResponse>;
}

/**
 * What the host gives an in-process runner. The boundary is a type, not a
 * convention: a runner that uses only `model` cannot exfiltrate to another
 * host or read a secret.
 */
export interface InProcessContext {
  /**
   * The host-mediated model client. Optional only while hosts written
   * against contract v1 exist; new runners use nothing else for IO.
   */
  readonly model?: ModelClient;
  /** Reports an event; the host writes the transcript, feeds activity and collects usage from these. */
  emit(event: AgentEvent): void;
  /** Aborted on timeout, supersede or shutdown. */
  readonly signal: AbortSignal;
  /**
   * @deprecated Use {@link InProcessContext.model}. A raw `fetch` can reach
   * any address; hosts will stop providing a general one.
   */
  readonly fetch: typeof fetch;
  /**
   * @deprecated Use {@link InProcessContext.model}; the host attaches the
   * credential. Reads an allowed environment variable by name (the request's
   * auth names only); undefined when unset.
   */
  secret(name: string): string | undefined;
}

/** What an in-process run returns. */
export interface InProcessResult {
  /** The model's final answer; empty when there was none. */
  readonly finalMessage: string;
  readonly usage?: UsageReport;
  /** The model that actually answered, when the provider reports it. */
  readonly model?: string;
  /** See `RunResult.answeredApart`. */
  readonly answeredApart?: true;
}

/**
 * A runner that calls a model API directly instead of starting a CLI. The
 * host wraps it with the same timeout, transcript, usage accounting and
 * failure handling as a CLI adapter. Tools, if any, are executed by the host
 * inside the workspace. The model is given no credential and no shell of its
 * own, but a command the operator allow-lists for it is an ordinary process
 * on the host: that is a tool policy, not a sandbox.
 */
export interface InProcessRunner extends RunnerInfo {
  readonly family: "in-process";
  /** Rejects with the provider's error; the host passes it to {@link classify}. */
  run(request: RunRequest, context: InProcessContext): Promise<InProcessResult>;
  /** Pure. Maps a thrown error to a failure class (HTTP 429, 401, 5xx, connection refused). */
  classify(error: unknown): FailureVerdict;
}

/** Any runner. Callers switch on `family`. */
export type Runner = AgentRunner | InProcessRunner;

/** Looks up runners by id. Built from configuration by composition code. */
export interface RunnerRegistry {
  /** The runner, or undefined when the id is not configured. */
  get(id: string): Runner | undefined;
  ids(): readonly string[];
}

import type {
  CapabilityProfile,
  Enforcement,
  FailureVerdict,
  InProcessContext,
  InProcessResult,
  InProcessRunner,
  ProbeResult,
  RunRequest,
} from "../types.js";
import { createAnthropicClient, type AnthropicOptions } from "./anthropic.js";
import { classifyDirectError, MissingCredentialError } from "./errors.js";
import { fetchThroughModelClient } from "./hostTransport.js";
import { isLoopbackUrl } from "./http.js";
import { createOpenAiCompatibleClient, type OpenAiCompatibleOptions } from "./openai.js";
import {
  DEFAULT_RESULT_MARKERS,
  structuralResultCheck,
  type ResultCheck,
  type ResultMarkers,
} from "./resultCheck.js";
import { ModelSession } from "./session.js";
import { settleFinalAnswer, type RepairMode, type SettleOptions } from "./settle.js";
import {
  assertToolLoopLimits,
  DEFAULT_TOOL_LOOP_LIMITS,
  runToolLoop,
  TOOL_LOOP_GUIDE,
  type ToolLoopLimits,
} from "./toolLoop.js";
import type { ToolHostFactory } from "./toolHost.js";
import type { ProviderClient } from "./types.js";

/** The official origin of the Anthropic Messages API, used when configuration names no other. */
export const ANTHROPIC_DEFAULT_BASE_URL = "https://api.anthropic.com";

/** Which API a direct runner speaks, with that client's settings. */
export type DirectProvider =
  | ({ readonly kind: "openai-compatible" } & OpenAiCompatibleOptions)
  | ({ readonly kind: "anthropic" } & Omit<AnthropicOptions, "baseUrl"> & {
        readonly baseUrl?: string;
      });

/** What a probe needs, since a probe runs outside any job and so has no run context. */
export interface ProbeDeps {
  readonly fetch: typeof fetch;
  /** Reads an environment variable by name; undefined when unset. */
  secret(name: string): string | undefined;
  /** The variable holding the key, when the endpoint needs one. */
  readonly apiKeyEnv?: string;
  /** Give up after this long. */
  readonly timeoutMs?: number;
}

/** Settings of one direct runner. Built from configuration by composition code. */
export interface DirectRunnerOptions {
  /** The runner id from configuration. */
  readonly id: string;
  readonly provider: DirectProvider;
  /**
   * `single-shot`: the host supplies all context in the prompt and the model
   * answers once, with no tools. The cheapest path.
   *
   * `tool-loop`: the model may ask the host to run a small, bounded set of
   * tools inside the workspace. Needs `toolHost` and a model that supports
   * tool calling.
   */
  readonly mode: "single-shot" | "tool-loop";
  /** Builds the tool host for a run. Required for `tool-loop`. */
  readonly toolHost?: ToolHostFactory;
  /** Whether that tool host lets a run start commands. Absent: not known, so not said to be without. */
  readonly runsCommands?: boolean;
  /** Bounds of the tool loop; defaults apply to whatever is left out. None can be turned off. */
  readonly toolLimits?: Partial<ToolLoopLimits>;
  /**
   * True when the host commits to giving every run its mediated model client
   * ({@link InProcessContext.model}). The runner then refuses a run that
   * arrives without one, and only then is `single-shot` declared `sandboxed`:
   * with a raw `fetch` and a readable key, nothing but this code's own
   * behaviour keeps a run from reaching another address.
   */
  readonly hostMediatedModel?: boolean;
  /** Default model id. Always configuration; a request's own model wins. */
  readonly model?: string;
  readonly effort?: string;
  /** True for an endpoint with no paid allowance. Default: true when `baseUrl` is a loopback address. */
  readonly local?: boolean;
  /** Instructions sent as the system prompt, ahead of the request's prompt. */
  readonly system?: string;
  /** Output limit per model request, when the request names none. */
  readonly maxOutputTokens?: number;
  /** How the one repair turn is sent. Default `continue`. */
  readonly repair?: RepairMode;
  /** Decides whether a final answer is usable. Default: the structural check. */
  readonly resultCheck?: ResultCheck;
  readonly resultMarkers?: ResultMarkers;
  /** Present: the runner offers `probe()`. */
  readonly probe?: ProbeDeps;
  /** The time source, for reading a relative `Retry-After`. */
  readonly now?: () => Date;
}

const DEFAULT_MAX_REPAIR_ANSWER_CHARS = 20_000;
const DEFAULT_PROBE_TIMEOUT_MS = 5000;

/** Builds the provider client a runner's settings describe. */
export function createProviderClient(provider: DirectProvider): ProviderClient {
  if (provider.kind === "anthropic") {
    return createAnthropicClient({
      ...provider,
      baseUrl: provider.baseUrl ?? ANTHROPIC_DEFAULT_BASE_URL,
    });
  }
  return createOpenAiCompatibleClient(provider);
}

/** Everything one run needs, resolved once from the request and the runner's settings. */
export interface DirectRun {
  readonly session: ModelSession;
  readonly settle: SettleOptions;
}

/**
 * Resolves the model and the credential and opens the session. It throws
 * before any network call when the request cannot be served: an auth mode
 * this family does not offer, no model configured, or a named key variable
 * that is not set. When the host supplies its mediated model client, that is
 * the only network door used and no secret is read at all; otherwise only
 * the ONE variable the request names is read.
 */
export function openDirectRun(
  options: DirectRunnerOptions,
  client: ProviderClient,
  request: RunRequest,
  context: InProcessContext,
): DirectRun {
  if (request.auth.mode !== "api-key") {
    throw new Error(`runner ${options.id}: a direct runner supports only api-key authentication`);
  }
  const model = request.model ?? options.model;
  if (model === undefined || model === "") {
    throw new Error(`runner ${options.id}: no model is configured`);
  }
  if (options.hostMediatedModel === true && context.model === undefined) {
    throw new Error(
      `runner ${options.id}: this runner is declared host-mediated, but the host supplied no model client`,
    );
  }
  // Contract v2: the host mediates the network and attaches the credential, so
  // this code reads no secret. The raw `fetch` and `secret` are the v1 fallback.
  const mediated =
    context.model === undefined
      ? undefined
      : fetchThroughModelClient(context.model, providerBaseUrl(options.provider));
  const keyVariable = mediated === undefined ? request.auth.apiKeyEnv?.[0] : undefined;
  let apiKey: string | undefined;
  if (keyVariable !== undefined) {
    apiKey = context.secret(keyVariable);
    if (apiKey === undefined || apiKey === "") throw new MissingCredentialError(keyVariable);
  }
  const effort = request.effort ?? options.effort;
  const maxOutputTokens = request.maxOutputTokens ?? options.maxOutputTokens;
  const markers = options.resultMarkers ?? DEFAULT_RESULT_MARKERS;
  const system = [options.system ?? "", options.mode === "tool-loop" ? TOOL_LOOP_GUIDE : ""]
    .filter((part) => part !== "")
    .join("\n\n");
  return {
    session: new ModelSession({
      client,
      request,
      context,
      model,
      ...(system === "" ? {} : { system }),
      ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
      ...(effort === undefined ? {} : { effort }),
      ...(apiKey === undefined ? {} : { apiKey }),
      ...(mediated === undefined ? {} : { fetch: mediated }),
      ...(options.now === undefined ? {} : { now: options.now }),
    }),
    settle: {
      check: options.resultCheck ?? structuralResultCheck(markers),
      role: request.role,
      markers,
      repair: options.repair ?? "continue",
      maxRepairAnswerChars: DEFAULT_MAX_REPAIR_ANSWER_CHARS,
    },
  };
}

/**
 * Runs `body` and reports the run to the host: one `usage` event with the
 * totals (also when the run throws, so spent tokens are never lost from the
 * ledger) and one `final` event with the answer.
 */
export async function reportRun(
  run: DirectRun,
  context: InProcessContext,
  fallbackModel: string | undefined,
  body: () => Promise<string>,
): Promise<InProcessResult> {
  let finalMessage: string;
  try {
    finalMessage = await body();
  } finally {
    if (run.session.requestCount > 0) context.emit({ kind: "usage", ...run.session.usage() });
  }
  context.emit({ kind: "final", text: finalMessage });
  const model = run.session.model ?? fallbackModel;
  return {
    finalMessage,
    usage: run.session.usage(),
    ...(model === undefined ? {} : { model }),
    ...(run.session.withoutTask ? { answeredApart: true } : {}),
  };
}

/** The base URL a runner's settings resolve to. */
export function providerBaseUrl(provider: DirectProvider): string {
  return provider.baseUrl ?? ANTHROPIC_DEFAULT_BASE_URL;
}

/** Builds the `probe` function, or nothing when no probe dependencies were given. */
export function probeFor(
  options: DirectRunnerOptions,
  client: ProviderClient,
): { probe?: () => Promise<ProbeResult> } {
  const deps = options.probe;
  if (deps === undefined) return {};
  return {
    async probe(): Promise<ProbeResult> {
      let apiKey: string | undefined;
      if (deps.apiKeyEnv !== undefined) {
        apiKey = deps.secret(deps.apiKeyEnv);
        if (apiKey === undefined || apiKey === "") {
          return { ok: false, detail: new MissingCredentialError(deps.apiKeyEnv).message };
        }
      }
      try {
        await client.probe({
          fetch: deps.fetch,
          signal: AbortSignal.timeout(deps.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS),
          ...(apiKey === undefined ? {} : { apiKey }),
        });
        return { ok: true };
      } catch (error) {
        const verdict = classifyDirectError(error, { local: false });
        return { ok: false, detail: `${verdict.class}: ${verdict.detail ?? "no detail"}` };
      }
    },
  };
}

/**
 * Creates an in-process runner that calls a model API directly, with no CLI.
 *
 * In `single-shot` mode the model has no tools at all: it receives the prompt
 * and returns text, so `workspace-write` is not offered. The `read-only`
 * profile is declared `sandboxed` only with `hostMediatedModel`, where the
 * host's pinned model client is the one network door and this code holds no
 * key. Otherwise the run has a general `fetch` and reads a key by name, and
 * what keeps it in bounds is this code's own conduct: `tool-policy`.
 *
 * In `tool-loop` mode both profiles are offered at `tool-policy`: the host's
 * tool layer refuses anything outside the profile, but an allow-listed
 * command is an ordinary process running as the host user, not an
 * operating-system sandbox.
 */
export function createDirectRunner(options: DirectRunnerOptions): InProcessRunner {
  const client = createProviderClient(options.provider);
  const local = options.local ?? isLoopbackUrl(providerBaseUrl(options.provider));
  const toolHost = options.toolHost;
  if (options.mode === "tool-loop" && toolHost === undefined) {
    throw new Error(`runner ${options.id}: tool-loop mode needs a tool host`);
  }
  const limits: ToolLoopLimits = { ...DEFAULT_TOOL_LOOP_LIMITS, ...options.toolLimits };
  try {
    assertToolLoopLimits(limits);
  } catch (error) {
    throw new Error(
      `runner ${options.id}: ${error instanceof Error ? error.message : "bad limits"}`,
      { cause: error },
    );
  }
  const profiles: Partial<Record<CapabilityProfile, Enforcement>> =
    options.mode === "tool-loop"
      ? { "read-only": "tool-policy", "workspace-write": "tool-policy" }
      : { "read-only": options.hostMediatedModel === true ? "sandboxed" : "tool-policy" };
  return {
    family: "in-process",
    id: options.id,
    profiles,
    // The file tools check every path against the checkout, and only a run that writes gets commands.
    readsOutside: {
      "read-only": "no",
      ...(options.runsCommands === false ? { "workspace-write": "no" as const } : {}),
    },
    authModes: ["api-key"],
    defaults: {
      ...(options.model === undefined ? {} : { model: options.model }),
      ...(options.effort === undefined ? {} : { effort: options.effort }),
    },
    local,
    ...probeFor(options, client),
    async run(request: RunRequest, context: InProcessContext): Promise<InProcessResult> {
      if (profiles[request.profile] === undefined) {
        throw new Error(`runner ${options.id}: profile ${request.profile} is not offered`);
      }
      const run = openDirectRun(options, client, request, context);
      return reportRun(run, context, request.model ?? options.model, async () => {
        if (options.mode === "tool-loop" && toolHost !== undefined) {
          return runToolLoop(run.session, {
            host: toolHost({ cwd: request.cwd, profile: request.profile }),
            context,
            prompt: request.prompt,
            limits,
            settle: run.settle,
          });
        }
        run.session.addUser(request.prompt);
        const reply = await run.session.ask([]);
        return settleFinalAnswer(run.session, reply, run.settle);
      });
    },
    classify(error: unknown): FailureVerdict {
      return classifyDirectError(error, { local });
    },
  };
}

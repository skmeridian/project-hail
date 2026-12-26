import type { JsonObject } from "../../core/types.js";
import type { ProcessHost, RunnerAuth } from "../types.js";
import { parseAllowedCommand, type SandboxWrapper } from "./commandPolicy.js";
import type { DirectProvider, DirectRunnerOptions } from "./runner.js";
import type { RepairMode } from "./settle.js";
import { workspaceToolHostFactory } from "./workspaceToolHost.js";

/** What composition code supplies for the command tool of a `tool-loop` runner. */
export interface DirectRunnerDeps {
  /** Starts allow-listed commands. Absent: the command tool is not offered. */
  readonly processHost?: ProcessHost;
  /** The complete environment of a started command. Never a code-host credential. */
  readonly commandEnv?: Readonly<Record<string, string>>;
  /** True when the host gives every run its mediated model client; see `DirectRunnerOptions.hostMediatedModel`. */
  readonly hostMediatedModel?: boolean;
}

/**
 * The settings of one direct agent as they appear in a parsed configuration
 * file. This is a structural type, not a schema: validation (unknown keys,
 * URL shape, variable names) belongs to the configuration module, whose
 * parsed `type: direct` agent is assignable to this. The fields in the second
 * group are optional refinements this runner understands; a configuration
 * that does not have them yet simply leaves them out.
 *
 * A key is only ever referenced by the NAME of its environment variable;
 * there is no field that takes a credential value.
 */
export interface DirectAgentSettings {
  /** The wire format the endpoint speaks. */
  readonly api: "openai-compatible" | "anthropic-messages";
  /** API root. Required for `openai-compatible`; optional for `anthropic-messages`. */
  readonly base_url?: string | undefined;
  /** Model id. No default exists anywhere in the source. */
  readonly model: string;
  readonly mode: "single-shot" | "tool-loop";
  readonly auth: {
    readonly mode: "subscription" | "api-key";
    readonly api_key_env?: readonly string[] | undefined;
  };
  readonly effort?: string | undefined;
  /** True for an endpoint with no paid allowance. Omitted: guessed from a loopback `base_url`. */
  readonly local?: boolean | undefined;
  readonly max_output_tokens?: number | undefined;
  /** Repair turns when the result block is missing or invalid. This runner spends at most one. */
  readonly repair_turns?: number | undefined;
  /** `tool-loop` only. */
  readonly tools?:
    | {
        /**
         * Commands a `workspace-write` run may start: each entry is the command
         * followed by the WHOLE argument shape of an invocation, with `{path}`,
         * `{paths}` and `{text}` for the variable arguments.
         */
        readonly commands?: readonly (readonly string[])[] | undefined;
        /**
         * The argument vector that starts an operating-system sandbox; every
         * command is appended to it. Without one, an entry that runs code it
         * is given (a shell, an interpreter, a script or test runner) is refused.
         */
        readonly sandbox_wrapper?: readonly string[] | undefined;
        /** Further directory names no edit may write under, besides the built-in dependency stores. */
        readonly protected_dirs?: readonly string[] | undefined;
        /** Most model requests in one run. */
        readonly max_turns?: number | undefined;
        /** Stop a run once input plus output tokens reach this. */
        readonly max_total_tokens?: number | undefined;
        readonly max_tool_calls_per_turn?: number | undefined;
        readonly max_file_bytes?: number | undefined;
        readonly max_output_chars?: number | undefined;
        readonly command_timeout_ms?: number | undefined;
        /** Directory names a search does not descend into. */
        readonly ignore_dirs?: readonly string[] | undefined;
      }
    | undefined;

  /** How the repair turn is sent. Default `continue`. */
  readonly repair?: Exclude<RepairMode, "off"> | undefined;
  readonly stream?: boolean | undefined;
  /** Pass the effort tier to the provider. Default false: many servers reject the field. */
  readonly send_effort?: boolean | undefined;
  readonly system?: string | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly extra_body?: JsonObject | undefined;
  /** `openai-compatible` only. */
  readonly max_tokens_field?: "max_completion_tokens" | "max_tokens" | undefined;
  /** `openai-compatible` only. */
  readonly system_role?: "system" | "developer" | undefined;
  /** `anthropic-messages` only. */
  readonly api_version?: string | undefined;
}

/** Drops keys whose value is undefined, so optional settings stay absent instead of being set to undefined. */
export function defined<T extends Record<string, unknown>>(
  value: T,
): { [K in keyof T]?: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as {
    [K in keyof T]?: Exclude<T[K], undefined>;
  };
}

/** Maps the provider part of an agent's settings. Rejects a field that belongs to the other wire format. */
export function directProviderFromSettings(
  id: string,
  settings: DirectAgentSettings,
): DirectProvider {
  const shared = defined({
    stream: settings.stream,
    sendEffort: settings.send_effort,
    headers: settings.headers,
    extraBody: settings.extra_body,
  });
  if (settings.api === "anthropic-messages") {
    if (settings.max_tokens_field !== undefined || settings.system_role !== undefined) {
      throw new Error(`agent ${id}: max_tokens_field and system_role apply to openai-compatible`);
    }
    return {
      kind: "anthropic",
      ...shared,
      ...defined({ baseUrl: settings.base_url, apiVersion: settings.api_version }),
    };
  }
  if (settings.base_url === undefined) {
    throw new Error(`agent ${id}: base_url is required for an openai-compatible agent`);
  }
  if (settings.api_version !== undefined) {
    throw new Error(`agent ${id}: api_version applies to anthropic-messages`);
  }
  return {
    kind: "openai-compatible",
    baseUrl: settings.base_url,
    ...shared,
    ...defined({ maxTokensField: settings.max_tokens_field, systemRole: settings.system_role }),
  };
}

/**
 * Maps an agent's settings to runner options and to the auth settings that
 * requests for this runner must carry. Pure.
 *
 * It rejects what the runner cannot honour instead of quietly doing less:
 * `subscription` auth (there is no CLI session to borrow), more than one
 * key variable (exactly one credential is sent), and a command entry that
 * would hand the model code execution with no sandbox around it. In `single-shot` mode the
 * `tools` settings are ignored: that mode has no tools.
 */
export function directRunnerFromSettings(
  id: string,
  settings: DirectAgentSettings,
  deps: DirectRunnerDeps = {},
): { options: DirectRunnerOptions; auth: RunnerAuth } {
  if (settings.auth.mode !== "api-key") {
    throw new Error(`agent ${id}: a direct agent supports only auth mode api-key`);
  }
  const keys = settings.auth.api_key_env ?? [];
  if (keys.length > 1) {
    throw new Error(`agent ${id}: a direct agent takes at most one api_key_env variable`);
  }
  const tools = settings.tools ?? {};
  const sandbox = sandboxWrapperFrom(id, tools.sandbox_wrapper);
  const commands = (tools.commands ?? []).map((entry) => {
    try {
      return parseAllowedCommand(entry, { sandboxed: sandbox !== undefined });
    } catch (error) {
      throw new Error(
        `agent ${id}: tools.commands: ${error instanceof Error ? error.message : "invalid entry"}`,
        { cause: error },
      );
    }
  });
  const repair: RepairMode = settings.repair_turns === 0 ? "off" : (settings.repair ?? "continue");
  return {
    options: {
      id,
      provider: directProviderFromSettings(id, settings),
      mode: settings.mode,
      model: settings.model,
      repair,
      ...(settings.mode === "tool-loop"
        ? {
            runsCommands: commands.length > 0,
            toolHost: workspaceToolHostFactory({
              commands,
              limits: defined({
                maxFileBytes: tools.max_file_bytes,
                maxOutputChars: tools.max_output_chars,
                commandTimeoutMs: tools.command_timeout_ms,
              }),
              ...defined({
                ignoreDirs: tools.ignore_dirs,
                processHost: deps.processHost,
                commandEnv: deps.commandEnv,
                sandbox,
                protectedDirs: tools.protected_dirs,
              }),
            }),
            toolLimits: defined({
              maxTurns: tools.max_turns,
              maxTotalTokens: tools.max_total_tokens,
              maxToolCallsPerTurn: tools.max_tool_calls_per_turn,
              maxToolOutputChars: tools.max_output_chars,
            }),
          }
        : {}),
      ...defined({
        effort: settings.effort,
        local: settings.local,
        hostMediatedModel: deps.hostMediatedModel,
        system: settings.system,
        maxOutputTokens: settings.max_output_tokens,
      }),
    },
    auth: { mode: "api-key", ...(keys.length === 0 ? {} : { apiKeyEnv: [...keys] }) },
  };
}

/** Reads the sandbox wrapper setting: absent, or a non-empty argument vector. */
function sandboxWrapperFrom(
  id: string,
  wrapper: readonly string[] | undefined,
): SandboxWrapper | undefined {
  if (wrapper === undefined) return undefined;
  const [command, ...args] = wrapper;
  if (command === undefined || command === "") {
    throw new Error(`agent ${id}: tools.sandbox_wrapper must start with a command`);
  }
  return { command, args };
}

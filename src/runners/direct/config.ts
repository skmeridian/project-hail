import { z } from "zod";

import type { JsonObject } from "../../core/types.js";
import type { ProcessHost, RunnerAuth } from "../types.js";
import type { DirectProvider, DirectRunnerOptions } from "./runner.js";
import { workspaceToolHostFactory } from "./workspaceToolHost.js";

/** What composition code supplies for a `tool-loop` runner's command tool. */
export interface DirectRunnerDeps {
  /** Starts allow-listed commands. Absent: the command tool is not offered. */
  readonly processHost?: ProcessHost;
  /** The complete environment of a started command. Never a code-host credential. */
  readonly commandEnv?: Readonly<Record<string, string>>;
}

const envName = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/u, "must be the NAME of an environment variable, not a value");

const json: z.ZodType<unknown> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(json),
    z.record(z.string(), json),
  ]),
);

/**
 * The configuration block of one direct runner, as it is written in YAML.
 * Unknown keys are rejected so a typo cannot silently fall back to a default.
 * A key is only ever referenced by the name of its environment variable;
 * there is no field that takes a credential value.
 */
export const directRunnerConfigSchema = z.strictObject({
  /** The wire format the endpoint speaks. */
  provider: z.enum(["openai-compatible", "anthropic"]),
  /** API root. Required for `openai-compatible`; optional for `anthropic`. */
  base_url: z.url().optional(),
  /** Name of the variable holding the key. Omit for an endpoint that needs none. */
  api_key_env: envName.optional(),
  /** Model id. No default exists anywhere in the source. */
  model: z.string().min(1),
  mode: z.enum(["single-shot", "tool-loop"]).default("single-shot"),
  /** `tool-loop` only: bounds of the loop and of the workspace tools. */
  tools: z
    .strictObject({
      max_turns: z.number().int().positive().optional(),
      max_total_tokens: z.number().int().positive().optional(),
      max_tool_calls_per_turn: z.number().int().positive().optional(),
      max_file_bytes: z.number().int().positive().optional(),
      max_output_chars: z.number().int().positive().optional(),
      command_timeout_ms: z.number().int().positive().optional(),
      ignore_dirs: z.array(z.string().min(1)).optional(),
      /** Commands a `workspace-write` run may start. Each is a command and its required leading arguments. */
      commands: z
        .array(z.strictObject({ command: z.string().min(1), args: z.array(z.string()).optional() }))
        .optional(),
    })
    .optional(),
  effort: z.string().min(1).optional(),
  /** Overrides the loopback guess for "this endpoint has no paid allowance". */
  local: z.boolean().optional(),
  stream: z.boolean().optional(),
  max_output_tokens: z.number().int().positive().optional(),
  send_effort: z.boolean().optional(),
  repair: z.enum(["continue", "answer-only", "off"]).optional(),
  system: z.string().optional(),
  headers: z.record(z.string(), z.string()).optional(),
  extra_body: z.record(z.string(), json).optional(),
  /** `openai-compatible` only. */
  max_tokens_field: z.enum(["max_completion_tokens", "max_tokens"]).optional(),
  /** `openai-compatible` only. */
  system_role: z.enum(["system", "developer"]).optional(),
  /** `anthropic` only. */
  api_version: z.string().min(1).optional(),
});

/** A validated direct-runner configuration block. */
export type DirectRunnerConfig = z.infer<typeof directRunnerConfigSchema>;

/** Drops keys whose value is undefined, so optional settings stay absent instead of being set to undefined. */
function defined<T extends Record<string, unknown>>(
  value: T,
): { [K in keyof T]?: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as {
    [K in keyof T]?: Exclude<T[K], undefined>;
  };
}

/**
 * Maps a validated configuration block to runner settings and to the auth
 * settings requests for this runner must carry. Pure. It rejects a
 * combination the schema cannot express: an OpenAI-compatible runner without
 * a base URL, or a field that belongs to the other provider.
 */
export function directRunnerFromConfig(
  id: string,
  config: DirectRunnerConfig,
  deps: DirectRunnerDeps = {},
): { options: DirectRunnerOptions; auth: RunnerAuth } {
  if (config.tools !== undefined && config.mode !== "tool-loop") {
    throw new Error(`runner ${id}: tools applies to mode tool-loop`);
  }
  const tools = config.tools ?? {};
  const shared = defined({
    stream: config.stream,
    sendEffort: config.send_effort,
    headers: config.headers,
    extraBody: config.extra_body as JsonObject | undefined,
  });
  let provider: DirectProvider;
  if (config.provider === "anthropic") {
    if (config.max_tokens_field !== undefined || config.system_role !== undefined) {
      throw new Error(`runner ${id}: max_tokens_field and system_role apply to openai-compatible`);
    }
    provider = {
      kind: "anthropic",
      ...shared,
      ...defined({ baseUrl: config.base_url, apiVersion: config.api_version }),
    };
  } else {
    if (config.base_url === undefined) {
      throw new Error(`runner ${id}: base_url is required for an openai-compatible runner`);
    }
    if (config.api_version !== undefined) {
      throw new Error(`runner ${id}: api_version applies to anthropic`);
    }
    provider = {
      kind: "openai-compatible",
      baseUrl: config.base_url,
      ...shared,
      ...defined({ maxTokensField: config.max_tokens_field, systemRole: config.system_role }),
    };
  }
  return {
    options: {
      id,
      provider,
      mode: config.mode,
      model: config.model,
      ...(config.mode === "tool-loop"
        ? {
            toolHost: workspaceToolHostFactory({
              limits: defined({
                maxFileBytes: tools.max_file_bytes,
                maxOutputChars: tools.max_output_chars,
                commandTimeoutMs: tools.command_timeout_ms,
              }),
              ...defined({
                ignoreDirs: tools.ignore_dirs,
                commands: tools.commands?.map((entry) => defined(entry)) as
                  { command: string; args?: string[] }[] | undefined,
                processHost: deps.processHost,
                commandEnv: deps.commandEnv,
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
        effort: config.effort,
        local: config.local,
        system: config.system,
        maxOutputTokens: config.max_output_tokens,
        repair: config.repair,
      }),
    },
    auth: {
      mode: "api-key",
      ...(config.api_key_env === undefined ? {} : { apiKeyEnv: [config.api_key_env] }),
    },
  };
}

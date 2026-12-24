import type { AdapterSpecInput } from "../../../src/runners/spec/schema.js";
import type { ExitInfo, RunnerAuth, RunRequest } from "../../../src/runners/types.js";

/** An invented CLI, used to exercise every spec feature without naming a real tool. */
export const exampleSpec: AdapterSpecInput = {
  command: "example-agent",
  version_args: ["--version"],
  effort_map: { max: "high" },
  prompt: { via: "file" },
  files: { tools: { path: "tools.json", content: '{"servers":{}}' } },
  args: [
    ["run", "--json"],
    ["--model", "{model}"],
    ["--effort={effort}"],
    ["--tools", "{file:tools}"],
    ["{profile}"],
    ["{auth}"],
    ["--cd", "{cwd}"],
    ["--last", "{scratch:last.txt}"],
    ["--prompt-file", "{prompt_file}"],
  ],
  profiles: {
    "read-only": { enforcement: "tool-policy", args: ["--mode", "read"] },
    "workspace-write": {
      enforcement: "prompt-only",
      args: ["--mode", "write"],
      env: { EXAMPLE_WRITE: "1" },
    },
  },
  auth: {
    api_key_env: ["EXAMPLE_API_KEY", "EXAMPLE_ALT_KEY"],
    config_home_env: "EXAMPLE_HOME",
    subscription: { inherit: ["EXAMPLE_SESSION"] },
    "api-key": { args: ["--no-login"], isolate_config_home: true },
  },
  output: {
    format: "jsonl",
    events: [
      { when: { type: "start" }, emit: "init", fields: { model: "model" } },
      {
        when: { type: "message" },
        each: "parts",
        item: { kind: "text" },
        emit: "text",
        fields: { text: "text" },
      },
      {
        when: { type: "message" },
        each: "parts",
        item: { kind: "call" },
        emit: "tool",
        fields: { id: "id", name: "tool|name", input: "input" },
      },
      {
        when: { type: "tool_done" },
        emit: "tool-result",
        fields: { id: "id", ok: "!failed", output: "output" },
      },
      {
        when: { type: "done" },
        emit: "usage",
        fields: { inputTokens: "usage.in", outputTokens: "usage.out", costUsd: "cost" },
      },
      { when: { type: "done" }, emit: "final", fields: { text: "answer", isError: "failed" } },
      { when: { type: "error" }, emit: "error", fields: { text: "message" } },
      { when: { type: ["ping", "progress"] }, emit: "ignore" },
    ],
    final: { from: ["file", "event", "text-all"], file: "last.txt" },
  },
  failures: [
    {
      pattern: "request failed \\(status (\\d{3})\\)",
      by_capture: { "429": "usage-exhausted", "401": "auth", "426": "outdated" },
      reset: { pattern: "resets at (\\S+)", as: "iso" },
    },
    { class: "capacity", pattern: "server is overloaded", unless: "quota" },
    { class: "auth", pattern: "^not signed in", self_exited_only: true, streams: ["stderr"] },
  ],
};

export const subscription: RunnerAuth = { mode: "subscription" };
export const apiKey: RunnerAuth = { mode: "api-key", apiKeyEnv: ["EXAMPLE_API_KEY"] };

export function request(overrides: Partial<RunRequest> = {}): RunRequest {
  return {
    runId: "run-1",
    threadKey: "octo-org/widgets#7",
    role: "review",
    profile: "read-only",
    cwd: "workspace",
    prompt: "Review the quoted diff.",
    auth: subscription,
    timeoutMs: 60_000,
    scratchDir: "scratch",
    ...overrides,
  };
}

export function exit(
  overrides: Partial<ExitInfo> = {},
  files: Record<string, string> = {},
): ExitInfo {
  return {
    exitCode: 1,
    stdout: "",
    stderr: "",
    durationMs: 10,
    timedOut: false,
    idleKilled: false,
    postFinalKilled: false,
    readFile: (path) => files[path] ?? null,
    ...overrides,
  };
}

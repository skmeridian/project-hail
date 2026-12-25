import type { AdapterSpecInput } from "../spec/schema.js";
import { atLineStart } from "./anchor.js";

/**
 * Gemini CLI (`gemini`), headless mode with a streaming JSON output.
 *
 * The CLI was not installed where this spec was written. Flags, exit codes
 * and environment variables come from the vendor's documentation; event
 * field names and failure wording are assumptions. Because confinement was
 * not observed, both profiles declare `prompt-only`; raise a runner's
 * enforcement in configuration after checking it on your host. See
 * docs/runners.md for the verification record.
 */
export const gemini: AdapterSpecInput = {
  command: "gemini",
  version_args: ["--version"],
  // Piped input is the prompt; a non-terminal stdin selects headless mode.
  prompt: { via: "stdin" },
  args: [["--output-format", "stream-json"], ["--model", "{model}"], ["{auth}"], ["{profile}"]],
  profiles: {
    // Default approval: a tool call that needs approval cannot get one without a terminal.
    "read-only": { enforcement: "prompt-only", args: ["--approval-mode", "default"] },
    "workspace-write": { enforcement: "prompt-only", args: ["--approval-mode", "auto_edit"] },
  },
  auth: {
    api_key_env: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
    config_home_env: "GEMINI_CLI_HOME",
    subscription: {},
    "api-key": { isolate_config_home: true },
  },
  output: {
    format: "jsonl",
    events: [
      { when: { type: "init" }, emit: "init", fields: { model: "model" } },
      { when: { type: "message", role: "assistant" }, emit: "text", fields: { text: "content" } },
      { when: { type: "message", role: "user" }, emit: "ignore" },
      {
        when: { type: "tool_use" },
        emit: "tool",
        fields: { id: "tool_id", name: "tool_name", input: "parameters" },
      },
      {
        when: { type: "tool_result" },
        emit: "tool-result",
        fields: { id: "tool_id", output: "output" },
      },
      { when: { type: "error" }, emit: "error", fields: { text: "message|error.message" } },
      {
        when: { type: "result" },
        emit: "usage",
        fields: {
          inputTokens: "stats.input_tokens",
          outputTokens: "stats.output_tokens",
          cachedInputTokens: "stats.cached",
        },
      },
      {
        when: { type: "result", status: "error" },
        emit: "error",
        fields: { text: "error.message|error" },
      },
      { when: { type: "result" }, emit: "final" },
    ],
    final: { from: ["text-all"] },
  },
  failures: [
    {
      class: "usage-exhausted",
      self_exited_only: true,
      pattern: atLineStart(
        "you(?:'ve| have) exhausted your daily (?:quota|limit)",
        "daily (?:quota|limit) (?:exceeded|reached)",
        "you exceeded your current quota",
        "quota exceeded[^\\n]*per ?day",
      ),
    },
    {
      class: "auth",
      self_exited_only: true,
      pattern: atLineStart(
        "(?:status: )?(?:UNAUTHENTICATED|PERMISSION_DENIED)",
        "request had invalid (?:authentication )?credentials",
        "api key not valid",
        "please (?:log ?in|authenticate)",
      ),
    },
    {
      class: "capacity",
      pattern: atLineStart(
        "(?:status: )?(?:RESOURCE_EXHAUSTED|UNAVAILABLE)",
        "rate limit (?:reached|exceeded)",
        "(?:the )?(?:model|service|server) is overloaded",
      ),
    },
  ],
};

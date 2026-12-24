import type { AdapterSpecInput } from "../spec/schema.js";

/**
 * Claude Code (`claude`), non-interactive print mode with a JSON event stream.
 *
 * Flags were checked against `claude --help`; event shapes and failure
 * wording follow the vendor's published documentation and are not exercised
 * against a live session. See docs/runners.md for the verification record.
 *
 * Confinement is by tool policy: `--tools` limits which built-in tools exist
 * for the run and `--permission-prompts none` denies anything that would ask,
 * so a read-only run has no edit or shell tool at all. User-level tool
 * servers are excluded by `--strict-mcp-config`.
 */
export const claudeCode: AdapterSpecInput = {
  command: "claude",
  version_args: ["--version"],
  prompt: { via: "stdin" },
  args: [
    ["--print", "--output-format", "stream-json", "--verbose"],
    ["--no-session-persistence", "--strict-mcp-config", "--permission-prompts", "none"],
    ["--model", "{model}"],
    ["--effort", "{effort}"],
    ["{auth}"],
    ["{profile}"],
  ],
  profiles: {
    "read-only": { enforcement: "tool-policy", args: ["--tools", "Read,Grep,Glob"] },
    "workspace-write": {
      enforcement: "tool-policy",
      args: [
        "--permission-mode",
        "acceptEdits",
        "--tools",
        "Read,Grep,Glob,Edit,Write,Bash",
        "--allowedTools",
        "Bash(git *)",
        "--disallowedTools",
        "Bash(git push *)",
      ],
    },
  },
  auth: {
    api_key_env: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"],
    config_home_env: "CLAUDE_CONFIG_DIR",
    // The signed-in session, with every user customisation switched off.
    subscription: { args: ["--safe-mode"], inherit: ["CLAUDE_CODE_OAUTH_TOKEN"] },
    // Bare mode reads the key variable only; the sign-in and the keychain are never consulted.
    "api-key": { args: ["--bare"], isolate_config_home: true },
  },
  output: {
    format: "jsonl",
    events: [
      { when: { type: "system", subtype: "init" }, emit: "init", fields: { model: "model" } },
      {
        when: { type: "assistant" },
        each: "message.content",
        item: { type: "text" },
        emit: "text",
        fields: { text: "text" },
      },
      {
        when: { type: "assistant" },
        each: "message.content",
        item: { type: "thinking" },
        emit: "thinking",
        fields: { text: "thinking" },
      },
      {
        when: { type: "assistant" },
        each: "message.content",
        item: { type: "tool_use" },
        emit: "tool",
        fields: { id: "id", name: "name", input: "input" },
      },
      {
        when: { type: "user" },
        each: "message.content",
        item: { type: "tool_result" },
        emit: "tool-result",
        fields: { id: "tool_use_id", ok: "!is_error", output: "content" },
      },
      {
        when: { type: "result" },
        emit: "usage",
        fields: {
          inputTokens: "usage.input_tokens",
          outputTokens: "usage.output_tokens",
          cachedInputTokens: "usage.cache_read_input_tokens",
          costUsd: "total_cost_usd",
          turns: "num_turns",
        },
      },
      { when: { type: "result" }, emit: "final", fields: { text: "result", isError: "is_error" } },
    ],
    final: { from: ["event", "text-all"] },
  },
  failures: [
    {
      class: "usage-exhausted",
      pattern:
        "(?:hit|reached) your (?:[a-z0-9-]+ )?(?:usage )?limit|usage limit (?:reached|exceeded)|out of (?:extra )?usage|credit balance is too low",
    },
    {
      class: "auth",
      pattern:
        "invalid api key|not logged in|please run /login|authentication_error|oauth token (?:has )?expired",
    },
    {
      class: "outdated",
      pattern:
        "(?:needs|requires) an? (?:update|upgrade)|version (?:is )?no longer supported|please (?:update|upgrade) claude",
    },
    {
      class: "capacity",
      pattern: "overloaded|rate_limit_error|at capacity|temporarily unavailable",
    },
  ],
};

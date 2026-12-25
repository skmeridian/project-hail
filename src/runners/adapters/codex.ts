import type { AdapterSpecInput } from "../spec/schema.js";
import { afterStatus, anyOf, atLineStart } from "./anchor.js";

/**
 * Codex CLI (`codex exec`), non-interactive mode with JSONL events.
 *
 * Flags were checked against `codex exec --help`; event shapes and failure
 * wording follow the vendor's published documentation and are not exercised
 * against a live session. See docs/runners.md for the verification record.
 *
 * Confinement is the CLI's own operating-system sandbox, selected per
 * profile. Where that sandbox cannot start on a host, override the runner's
 * enforcement in configuration instead of leaving a claim that does not hold.
 * `--ignore-user-config` keeps user-level settings and tool servers out of
 * the run; sign-in state is still read from the configuration home.
 */
export const codex: AdapterSpecInput = {
  command: "codex",
  version_args: ["--version"],
  // The ladder's top tier is clamped to a value every release accepts.
  effort_map: { max: "high" },
  prompt: { via: "stdin" },
  args: [
    ["exec", "--json", "--color", "never", "--ephemeral", "--ignore-user-config"],
    ["--cd", "{cwd}"],
    ["--output-last-message", "{scratch:last-message.txt}"],
    ["--model", "{model}"],
    ["--effort", "{effort}"],
    ["{auth}"],
    ["{profile}"],
    // A lone dash reads the prompt from stdin.
    ["-"],
  ],
  profiles: {
    "read-only": { enforcement: "sandboxed", args: ["--sandbox", "read-only"] },
    "workspace-write": { enforcement: "sandboxed", args: ["--sandbox", "workspace-write"] },
  },
  auth: {
    api_key_env: ["OPENAI_API_KEY", "CODEX_API_KEY"],
    config_home_env: "CODEX_HOME",
    subscription: {},
    "api-key": { isolate_config_home: true },
  },
  output: {
    format: "jsonl",
    events: [
      { when: { type: "thread.started" }, emit: "init" },
      {
        when: { type: "item.completed", "item.type": "agent_message" },
        emit: "text",
        fields: { text: "item.text" },
      },
      {
        when: { type: "item.completed", "item.type": "reasoning" },
        emit: "thinking",
        fields: { text: "item.text" },
      },
      {
        when: { type: "item.started", "item.type": "command_execution" },
        emit: "tool",
        fields: { id: "item.id", name: "item.type", input: "item.command" },
      },
      {
        when: { type: "item.completed", "item.type": "command_execution" },
        emit: "tool-result",
        fields: { id: "item.id", output: "item.aggregated_output" },
      },
      {
        when: { type: "item.completed", "item.type": "file_change" },
        emit: "tool",
        fields: { id: "item.id", name: "item.type", input: "item.changes" },
      },
      {
        when: { type: "turn.completed" },
        emit: "usage",
        fields: {
          inputTokens: "usage.input_tokens",
          outputTokens: "usage.output_tokens",
          cachedInputTokens: "usage.cached_input_tokens",
        },
      },
      { when: { type: "turn.completed" }, emit: "final" },
      { when: { type: "turn.failed" }, emit: "error", fields: { text: "error.message" } },
      { when: { type: "error" }, emit: "error", fields: { text: "message" } },
      { when: { type: ["turn.started", "item.updated"] }, emit: "ignore" },
    ],
    final: { from: ["file", "text-last"], file: "last-message.txt" },
  },
  failures: [
    {
      class: "usage-exhausted",
      self_exited_only: true,
      pattern: anyOf(
        atLineStart(
          "you(?:'ve| have) hit your usage limit",
          "usage limit (?:reached|exceeded)",
          "you exceeded your current quota",
        ),
        afterStatus("insufficient_quota"),
      ),
    },
    {
      class: "auth",
      self_exited_only: true,
      pattern: atLineStart(
        "(?:unexpected )?status:? 401\\b",
        "not logged in",
        "(?:invalid|incorrect) api key",
        "(?:your )?(?:access |auth |oauth )?token (?:is |has )?expired",
        "(?:please )?run codex login",
      ),
    },
    {
      class: "outdated",
      self_exited_only: true,
      pattern: atLineStart(
        "this (?:model|feature|version)[^\\n]{0,30}(?:requires|needs) a newer version",
        "please (?:update|upgrade) codex",
        "unsupported (?:cli )?version",
      ),
    },
    {
      class: "capacity",
      pattern: anyOf(
        atLineStart(
          "exceeded retry limit, last status: (?:429|5\\d\\d)",
          "too many requests",
          "rate limit (?:reached|exceeded)",
          "(?:the )?(?:server|model|service) is (?:overloaded|at capacity)",
          "stream disconnected",
        ),
        afterStatus("server_error|rate_limit_exceeded"),
      ),
    },
    // Still an ordinary failure, but the notice can say what to correct.
    { class: "failed", pattern: atLineStart("the '[^'\\n]{1,80}' model is not supported") },
  ],
};

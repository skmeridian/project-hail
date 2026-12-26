import type { AdapterSpecInput } from "../spec/schema.js";
import { afterStatus, anyOf, atLineStart } from "./anchor.js";

/**
 * Codex CLI (`codex exec`), non-interactive mode with JSONL events.
 *
 * Run in live sessions through Hail with version 0.180.0 on Linux; what was
 * seen and what was not is recorded in docs/runners.md. The wording of a
 * used-up allowance, of an outdated client and of a busy service still
 * follows the vendor's documentation.
 *
 * Confinement is the CLI's own operating-system sandbox, selected per
 * profile. The sandbox alone is NOT enough: by default a command it stopped
 * may be run again outside it, and in a non-interactive run nobody is asked.
 * `approval_policy="never"` is what takes that way out, so the declared level
 * rests on both arguments. `--ignore-user-config` keeps user-level settings
 * and tool servers out of the run; sign-in state is still read from the
 * configuration home.
 */
export const codex: AdapterSpecInput = {
  command: "codex",
  version_args: ["--version"],
  // The ladder's top tier is clamped to a value every release accepts.
  effort_map: { max: "high" },
  prompt: { via: "stdin" },
  args: [
    ["exec", "--json", "--color", "never", "--ephemeral"],
    ["--ignore-user-config", "--ignore-rules"],
    // `--config` is deprecated: a release that drops one of the keys below must fail, not run without it.
    ["--strict-config"],
    // Without this a command the sandbox stopped can be run again OUTSIDE the sandbox.
    ["--config", 'approval_policy="never"'],
    // Instruction files of the checkout are written by the pull request.
    ["--config", "project_doc_max_bytes=0"],
    ["--config", "skills.include_instructions=false"],
    // The connectors of the signed-in account, and what else reaches past the sandbox.
    ["--disable", "apps", "--disable", "plugins", "--disable", "hooks"],
    ["--disable", "image_generation", "--web-search", "disabled", "--no-subagents"],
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
    // The sandbox limits writing and the network, not reading: seen in both profiles.
    "read-only": {
      enforcement: "sandboxed",
      reads_outside: "yes",
      args: ["--sandbox", "read-only"],
    },
    "workspace-write": {
      enforcement: "sandboxed",
      reads_outside: "yes",
      args: [
        ...["--sandbox", "workspace-write"],
        // The sandbox opens the whole of /tmp by default; the run has directories of its own.
        ...["--config", "sandbox_workspace_write.exclude_slash_tmp=true"],
        ...["--config", "sandbox_workspace_write.exclude_tmpdir_env_var=true"],
        // Off by default, but a default is not a promise.
        ...["--config", "sandbox_workspace_write.network_access=false"],
        ...["--add-dir", "{scratch}"],
        // Git's directory is read-only by default, and the agent has to commit.
        ...["--add-dir", "{cwd}/.git"],
      ],
    },
  },
  auth: {
    api_key_env: ["OPENAI_API_KEY", "CODEX_API_KEY"],
    config_home_env: "CODEX_HOME",
    // ChatGPT sign-ins are renewed in `auth.json`; the vendor allows no concurrent use of one file.
    subscription: { renews_sign_in: true, sign_in: { command: "codex login" } },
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
        fields: {
          id: "item.id",
          ok: "item.status=completed",
          exitCode: "item.exit_code",
          output: "item.aggregated_output",
        },
      },
      {
        when: { type: "item.completed", "item.type": "file_change" },
        emit: "tool",
        fields: { id: "item.id", name: "item.type", input: "item.changes" },
      },
      // The CLI reports a change of files once, when it has succeeded or failed.
      {
        when: { type: "item.completed", "item.type": "file_change" },
        emit: "tool-result",
        fields: { id: "item.id", ok: "item.status=completed" },
      },
      {
        when: { type: "item.started", "item.type": "mcp_tool_call" },
        emit: "tool",
        fields: {
          id: "item.id",
          name: "item.type",
          input: "item.server, item.tool, item.arguments",
        },
      },
      {
        when: { type: "item.completed", "item.type": "mcp_tool_call" },
        emit: "tool-result",
        fields: {
          id: "item.id",
          ok: "item.status=completed",
          output: "item.error.message|item.result.content",
        },
      },
      // The query may not be known when a search starts. It is taken from the end, so that a few
      // searches in a row, each with an empty query, are not mistaken for the same call.
      {
        when: { type: "item.started", "item.type": "web_search" },
        emit: "tool",
        fields: { id: "item.id", name: "item.type" },
      },
      {
        when: { type: "item.completed", "item.type": "web_search" },
        emit: "tool-result",
        fields: { id: "item.id", name: "item.type", output: "item.query, item.action" },
      },
      // A tool without an item type of its own. It has a name and nothing else. `exec` is reported
      // when it starts, before the commands it runs; most others only when they have ended.
      {
        when: { type: "item.started", "item.type": "tool_call" },
        emit: "tool",
        fields: { id: "item.id", name: "item.tool" },
      },
      {
        when: { type: "item.completed", "item.type": "tool_call" },
        emit: "tool-result",
        fields: { id: "item.id", name: "item.tool" },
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
        // Every ending of this message in the CLI's source asks for a new sign-in.
        "your access token could not be refreshed\\b",
      ),
    },
    {
      class: "outdated",
      self_exited_only: true,
      pattern: atLineStart(
        // The option parser's answer to a flag this version does not have.
        "unexpected argument '--(?:ephemeral|ignore-user-config|ignore-rules|strict-config|disable|web-search|no-subagents)\\b",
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

import type { AdapterSpecInput } from "../spec/schema.js";
import { afterStatus, atLineStart } from "./anchor.js";

/**
 * The only `git` subcommands a `workspace-write` run may start: enough to
 * inspect the tree and to stage and commit. Nothing that talks to a remote,
 * changes configuration or rewrites history.
 */
export const CLAUDE_CODE_GIT_SUBCOMMANDS = [
  "status",
  "diff",
  "log",
  "show",
  "add",
  "rm",
  "mv",
  "commit",
] as const;

/**
 * Permission rules that allow each named subcommand, bare and with
 * arguments. The rule names the subcommand as the FIRST word after `git`, so
 * an option placed before it (`git -c …`, `git -C …`, `git --exec-path=…`),
 * an alias and every other subcommand match no rule. With
 * `--permission-prompts none`, what matches no allow rule is denied.
 */
export const CLAUDE_CODE_GIT_ALLOW: readonly string[] = CLAUDE_CODE_GIT_SUBCOMMANDS.flatMap(
  (subcommand) => [`Bash(git ${subcommand})`, `Bash(git ${subcommand} *)`],
);

/**
 * Deny rules for the known escapes. They repeat what the allow list already
 * implies. The CLI's documentation gives a deny rule precedence over an
 * allow rule, so they are meant to hold even if an allow rule from another
 * settings source is wider than ours; that precedence was not observed here.
 */
export const CLAUDE_CODE_GIT_DENY: readonly string[] = [
  "Bash(git -c *)",
  "Bash(git -C *)",
  "Bash(git --exec-path*)",
  "Bash(git --git-dir*)",
  "Bash(git --work-tree*)",
  "Bash(git --config-env*)",
  "Bash(git config)",
  "Bash(git config *)",
  "Bash(git push)",
  "Bash(git push *)",
  "Bash(git remote *)",
  "Bash(git submodule *)",
];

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
 * servers are excluded by `--strict-mcp-config`, and `--restricted` keeps the
 * settings files of the repository (which a pull request controls) from
 * adding permission rules.
 *
 * A `workspace-write` run may edit files and start only the `git`
 * subcommands in {@link CLAUDE_CODE_GIT_SUBCOMMANDS}. That is a policy of
 * the CLI's permission layer, not a sandbox, and it has limits that
 * docs/runners.md states: an allowed subcommand still takes its own options,
 * `git commit` runs the repository's hooks, and how the CLI matches a rule
 * against a compound shell command was read in its documentation, not
 * observed.
 */
export const claudeCode: AdapterSpecInput = {
  command: "claude",
  version_args: ["--version"],
  prompt: { via: "stdin" },
  args: [
    ["--print", "--output-format", "stream-json", "--verbose"],
    ["--no-session-persistence", "--strict-mcp-config", "--permission-prompts", "none"],
    ["--restricted"],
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
        // One rule per argument: both options take a list, and a rule contains spaces.
        "--allowedTools",
        ...CLAUDE_CODE_GIT_ALLOW,
        "--disallowedTools",
        ...CLAUDE_CODE_GIT_DENY,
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
      self_exited_only: true,
      pattern: atLineStart(
        "you(?:'ve| have) (?:hit|reached) your (?:[a-z0-9-]+ )?(?:usage )?limit",
        "(?:claude )?usage limit (?:reached|exceeded)",
        "you(?:'re| are) out of (?:extra )?usage",
        "your credit balance is too low",
      ),
    },
    {
      class: "auth",
      self_exited_only: true,
      pattern: atLineStart(
        "invalid api key",
        "not logged in",
        "please run /login",
        "(?:your )?oauth token (?:has )?expired",
        afterStatus("authentication_error"),
      ),
    },
    {
      class: "outdated",
      self_exited_only: true,
      pattern: atLineStart(
        "(?:this|your) (?:client|version|cli)[^\\n]{0,40}(?:needs|requires) an? (?:update|upgrade)",
        "(?:this|your) version (?:is )?no longer supported",
        "please (?:update|upgrade) claude",
      ),
    },
    {
      class: "capacity",
      pattern: atLineStart(
        "(?:the )?(?:service|server|model|api) is (?:overloaded|at capacity|temporarily unavailable)",
        afterStatus("overloaded_error|rate_limit_error"),
      ),
    },
  ],
};

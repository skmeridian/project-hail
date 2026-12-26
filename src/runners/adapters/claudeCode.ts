import type { AdapterSpecInput } from "../spec/schema.js";
import { afterStatus, anyOf, atLineStart } from "./anchor.js";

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
 * The subcommands that print history or differences. `git` lets each of
 * them start a program (an external diff driver or a text-conversion
 * filter, both named by configuration and attributes inside the checkout)
 * and write its output to any path (`--output`). They are allowed only in
 * the form that begins with {@link CLAUDE_CODE_GIT_SAFE_DIFF}.
 */
export const CLAUDE_CODE_GIT_DIFF_SUBCOMMANDS = ["diff", "log", "show"] as const;

/** The options a history or difference subcommand must begin with: no external diff driver, no text conversion. */
export const CLAUDE_CODE_GIT_SAFE_DIFF = "--no-ext-diff --no-textconv";

function isDiffSubcommand(subcommand: string): boolean {
  return (CLAUDE_CODE_GIT_DIFF_SUBCOMMANDS as readonly string[]).includes(subcommand);
}

/**
 * Permission rules that allow each named subcommand, bare and with
 * arguments; `diff`, `log` and `show` only when they begin with
 * {@link CLAUDE_CODE_GIT_SAFE_DIFF}. The rule names the subcommand as the FIRST word after `git`, so
 * an option placed before it (`git -c …`, `git -C …`, `git --exec-path=…`),
 * an alias and every other subcommand match no rule. With
 * `--permission-prompts none`, what matches no allow rule is denied, EXCEPT
 * the commands the CLI itself takes for read-only (`id`, a plain `git diff`,
 * `cat` inside the checkout): it runs those without a rule.
 */
export const CLAUDE_CODE_GIT_ALLOW: readonly string[] = CLAUDE_CODE_GIT_SUBCOMMANDS.flatMap(
  (subcommand) => {
    const head = isDiffSubcommand(subcommand)
      ? `git ${subcommand} ${CLAUDE_CODE_GIT_SAFE_DIFF}`
      : `git ${subcommand}`;
    return [`Bash(${head})`, `Bash(${head} *)`];
  },
);

/**
 * Deny rules for the known escapes. They repeat what the allow list already
 * implies. A deny rule wins over an allow rule (observed with version
 * 2.1.358), so they hold even if an allow rule from another settings source
 * is wider than ours.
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
  // A later option would undo the required prefix, and --output writes to any path.
  ...CLAUDE_CODE_GIT_DIFF_SUBCOMMANDS.flatMap((subcommand) => [
    `Bash(git ${subcommand} *--output*)`,
    `Bash(git ${subcommand} *--ext-diff*)`,
    `Bash(git ${subcommand} *--textconv*)`,
  ]),
];

/**
 * Deny rules that keep the file tools out of git's own directory, in every
 * profile.
 *
 * `.git/config` is a way to run code: `core.fsmonitor` there names a program
 * that the next `git status` or `git diff` starts, `core.hooksPath` and
 * `.git/hooks` do the same for `git commit`, and a `.git` FILE (a worktree's
 * pointer) can redirect git to a directory with a configuration of the
 * agent's choosing. So nothing named `.git`, and nothing below a directory
 * of that name, may be written by `Edit` or `Write`, at the top of the
 * checkout or anywhere inside it.
 *
 * The path form `Tool(pattern)` is not in the CLI's `--help`. With version
 * 2.1.358 on Linux it was seen to hold in the `workspace-write` profile:
 * every write under a `.git`, by either file tool or by the shell, was denied.
 */
export const CLAUDE_CODE_GIT_DIR_DENY: readonly string[] = ["Edit", "Write"].flatMap((tool) => [
  `${tool}(.git)`,
  `${tool}(.git/**)`,
  `${tool}(**/.git)`,
  `${tool}(**/.git/**)`,
]);

/**
 * Claude Code (`claude`), non-interactive print mode with a JSON event stream.
 *
 * Run in live sessions through Hail with version 2.1.358 on Linux; what was
 * seen and what was not is recorded in docs/runners.md. The wording of a
 * used-up allowance, of an outdated client and of a busy service still
 * follows the vendor's documentation.
 *
 * A `read-only` run is confined by tool policy: `--tools` limits which
 * built-in tools exist for the run and `--permission-prompts none` denies
 * anything that would ask, so the run has no edit or shell tool at all.
 * User-level tool servers are excluded by `--strict-mcp-config`. It is
 * given {@link CLAUDE_CODE_GIT_DIR_DENY} all the same, so a later change to
 * its tool list cannot quietly open git's directory to the file tools.
 *
 * A `workspace-write` run is given permission rules that allow file edits
 * and only the `git` subcommands in {@link CLAUDE_CODE_GIT_SUBCOMMANDS}.
 * The profile is declared `prompt-only`. In live sessions the deny rules
 * held, but the allow list is not closed: the CLI also runs commands it takes
 * for read-only, and what is on that list is its own decision, version by
 * version. And `git commit` is a way to run code:
 * it executes the hooks under `.git/hooks`, and `git status` and `git diff`
 * start the program `core.fsmonitor` names in `.git/config`. Both profiles
 * therefore deny the file tools everything under `.git`
 * ({@link CLAUDE_CODE_GIT_DIR_DENY}).
 *
 * The allowed `git` rules do NOT require `-c core.fsmonitor=false -c
 * core.hooksPath=<null device>` in front of the subcommand, on purpose. An
 * allow rule could name that exact prefix, but a deny rule wins over an
 * allow rule and a rule pattern has no negation, so the blanket deny
 * `Bash(git -c *)` would have to go: arbitrary `-c` would then be held back
 * only by the absence of an allow rule, and any wider allow rule from
 * another settings source would re-open `git -c alias.x=!cmd`. The null
 * device also has no spelling that is the same on every host. An operator who
 * has checked those points on their CLI version may raise the runner to
 * `tool-policy` with the `enforcement` override; docs/runners.md lists the
 * checks.
 *
 * The `restricted` option (on by default) passes `--restricted`, which
 * keeps the settings files of the repository, which a pull request
 * controls, from adding permission rules. A CLI version without the flag
 * rejects it; that failure is classified `outdated`, and the option can be
 * turned off per runner.
 */
export const claudeCode: AdapterSpecInput = {
  command: "claude",
  version_args: ["--version"],
  prompt: { via: "stdin" },
  args: [
    ["--print", "--output-format", "stream-json", "--verbose"],
    ["--no-session-persistence", "--strict-mcp-config", "--permission-prompts", "none"],
    ["{option:restricted}"],
    ["--model", "{model}"],
    ["--effort", "{effort}"],
    ["{auth}"],
    ["{profile}"],
  ],
  options: {
    restricted: { default: true, args: ["--restricted"] },
  },
  profiles: {
    "read-only": {
      enforcement: "tool-policy",
      // Tried: `--restricted` refused each of the three tools, also through a link in the checkout.
      reads_outside: "no",
      refusal_tried_on: { platforms: ["linux"], from_version: "2.1.358" },
      args: ["--tools", "Read,Grep,Glob", "--disallowedTools", ...CLAUDE_CODE_GIT_DIR_DENY],
    },
    "workspace-write": {
      // Not `tool-policy`: the CLI also runs commands that match no rule below. See the note above.
      enforcement: "prompt-only",
      // The file tools refuse, but a commit message can be taken from a file.
      reads_outside: "yes",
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
        ...CLAUDE_CODE_GIT_DIR_DENY,
      ],
    },
  },
  auth: {
    api_key_env: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"],
    config_home_env: "CLAUDE_CONFIG_DIR",
    // The signed-in session, with every user customisation switched off.
    subscription: {
      args: ["--safe-mode"],
      token_env: "CLAUDE_CODE_OAUTH_TOKEN",
      sign_in: { command: "claude auth login", token_command: "claude setup-token" },
    },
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
          // `input_tokens` alone leaves out everything that touched the cache: most of a run.
          inputTokens:
            "usage.input_tokens + usage.cache_creation_input_tokens + usage.cache_read_input_tokens",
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
      pattern: anyOf(
        atLineStart(
          "invalid api key",
          "not logged in",
          "please run /login",
          "(?:your )?oauth token (?:has )?expired",
          // From the CLI's error reference. Only these endings: a network fault says "failed to authenticate" too.
          "failed to authenticate: oauth (?:token revoked|session expired)",
          "failed to authenticate: this login reached its time limit",
          "failed to authenticate: your claude\\.ai login expired",
          "failed to authenticate\\. api error: 401\\b",
          "login (?:expired|reached its time limit) ·",
          "oauth token revoked ·",
          "401 (?:oauth access token has expired|invalid authentication credentials)",
          "your account does not have access to claude\\.",
        ),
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
        // The option parser's answer to a flag this version does not have.
        "unknown option '?--restricted\\b",
      ),
    },
    {
      class: "capacity",
      pattern: anyOf(
        atLineStart(
          "(?:the )?(?:service|server|model|api) is (?:overloaded|at capacity|temporarily unavailable)",
          // Two runs on one sign-in: the other one is renewing it, so a retry is all it takes.
          "(?:could not refresh your login because|failed to refresh oauth token:) another claude code process",
        ),
        afterStatus("overloaded_error|rate_limit_error"),
      ),
    },
    // Still an ordinary failure, but the notice can say what to correct.
    { class: "failed", pattern: atLineStart("there's an issue with the selected model") },
  ],
};

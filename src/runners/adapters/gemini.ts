import { ISOLATED_HOME } from "../spec/plan.js";
import type { AdapterSpecInput } from "../spec/schema.js";
import { atLineStart } from "./anchor.js";

/** Declares the checkout not trusted, whatever the settings say. */
const RESTRICTED = { GEMINI_CLI_TRUST_WORKSPACE: "false" };

/**
 * Gemini CLI (`gemini`), headless mode with a streaming JSON output.
 *
 * Started with version 0.74.1 against a local stand-in for the model; no
 * real model was asked, and failure wording is an assumption. Both profiles
 * therefore declare `prompt-only`; raise a runner's enforcement in
 * configuration after checking it on your host. See docs/runners.md for the
 * verification record.
 *
 * Without a terminal the CLI refuses a directory that nobody trusted. It is
 * not told to trust the checkout: that would load the checkout's settings and
 * start the programs they name. Instead the question is switched off in the
 * settings and the checkout is declared not trusted, which is the CLI's
 * restricted mode. That mode ignores `auto_edit`, so the write profile allows
 * the two edit tools by a policy file.
 */
export const gemini: AdapterSpecInput = {
  command: "gemini",
  version_args: ["--version"],
  // Piped input is the prompt; a non-terminal stdin selects headless mode.
  prompt: { via: "stdin" },
  files: {
    // In the throwaway home of api-key mode. With a subscription the operator's own settings count.
    settings: {
      path: `${ISOLATED_HOME}/.gemini/settings.json`,
      content: JSON.stringify({
        security: { folderTrust: { enabled: false } },
        advanced: { ignoreLocalEnv: true },
      }),
    },
    edits: {
      path: "gemini/edits.toml",
      content:
        '[[rule]]\ntoolName = ["write_file", "replace"]\ndecision = "allow"\npriority = 100\n',
    },
  },
  args: [["--output-format", "stream-json"], ["--model", "{model}"], ["{auth}"], ["{profile}"]],
  profiles: {
    // Default approval: a tool call that needs approval cannot get one without a terminal.
    "read-only": {
      enforcement: "prompt-only",
      args: ["--approval-mode", "default"],
      env: RESTRICTED,
    },
    "workspace-write": {
      enforcement: "prompt-only",
      args: ["--approval-mode", "default", "--policy", "{file:edits}"],
      env: RESTRICTED,
    },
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
      class: "failed",
      // Exit code of the refused directory. The CLI prints the sentence in red.
      exit_codes: [55],
      streams: ["stderr"],
      pattern: "^(?:\\u001b\\[31m)?Gemini CLI is not running in a trusted directory",
      detail:
        "Gemini CLI did not start: the setting security.folderTrust.enabled is missing or not false in " +
        ".gemini/settings.json of the worker's GEMINI_CLI_HOME. Do not trust the checkout instead: " +
        "that would run programs a pull request names.",
    },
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

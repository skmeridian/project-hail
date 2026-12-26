import type { AdapterSpecInput } from "../spec/schema.js";
import { atLineStart } from "./anchor.js";

/**
 * An error that begins with an HTTP status; group 1 is the status. Only
 * these openings count: "Request failed with status code 401", "provider
 * returned status: 429", "unexpected status 503", "status code 402".
 */
const STATUS = atLineStart(
  "(?:request failed with |provider returned |unexpected )?status(?: code)?[: ]{1,2}(\\d{3})\\b",
);

/** Leaves out `opencode.json`, `.opencode/`, `AGENTS.md`, `CLAUDE.md` and the skills of the checkout. */
const WITHOUT_CHECKOUT_CONFIG = {
  OPENCODE_DISABLE_PROJECT_CONFIG: "1",
  OPENCODE_DISABLE_CLAUDE_CODE: "1",
  OPENCODE_DISABLE_EXTERNAL_SKILLS: "1",
};

/**
 * opencode (`opencode run`), an agent CLI that works with many model
 * providers, including local endpoints. Experimental.
 *
 * Started with version 1.19.6 against a local stand-in for the model; no real
 * model was asked. That the `plan` agent does not edit and the failure wording
 * are assumptions, so both profiles declare `prompt-only`. See docs/runners.md.
 *
 * The CLI is told to leave out the checkout's configuration, instruction files
 * and skills. One case has no switch: when the agent reads a file, the CLI adds
 * an `AGENTS.md` or `CONTEXT.md` of that file's directory, except the root's. A
 * pull request can write one, so both modes are marked
 * `requires_trusted_repo_config`.
 *
 * The prompt travels as an attached file with a short fixed message, so its
 * size is not bounded by the argument limit and its text never reaches argv.
 */
export const opencode: AdapterSpecInput = {
  command: "opencode",
  version_args: ["--version"],
  prompt: { via: "file" },
  args: [
    ["run", "Carry out the task in the attached file. It is your complete instruction."],
    ["--format", "json"],
    ["--model", "{model}"],
    ["{auth}"],
    ["{profile}"],
    ["--file", "{prompt_file}"],
  ],
  profiles: {
    "read-only": {
      enforcement: "prompt-only",
      args: ["--agent", "plan"],
      env: WITHOUT_CHECKOUT_CONFIG,
    },
    "workspace-write": {
      enforcement: "prompt-only",
      args: ["--agent", "build", "--auto"],
      env: WITHOUT_CHECKOUT_CONFIG,
    },
  },
  auth: {
    // Provider keys this CLI may pick up. Stripped in subscription mode, where its stored sign-in is used.
    api_key_env: [
      "ANTHROPIC_API_KEY",
      "OPENAI_API_KEY",
      "GEMINI_API_KEY",
      "GOOGLE_GENERATIVE_AI_API_KEY",
      "OPENROUTER_API_KEY",
    ],
    subscription: { requires_trusted_repo_config: true },
    // No single home variable is documented; the per-user directories are pointed at scratch instead.
    "api-key": {
      requires_trusted_repo_config: true,
      set: {
        XDG_CONFIG_HOME: "{scratch:home/config}",
        XDG_DATA_HOME: "{scratch:home/data}",
        XDG_STATE_HOME: "{scratch:home/state}",
      },
    },
  },
  output: {
    format: "jsonl",
    events: [
      { when: { type: "text" }, emit: "text", fields: { text: "part.text" } },
      { when: { type: "reasoning" }, emit: "thinking", fields: { text: "part.text" } },
      {
        when: { type: "tool_use" },
        emit: "tool",
        fields: { id: "part.callID", name: "part.tool", input: "part.state.input" },
      },
      {
        when: { type: "tool_use" },
        emit: "tool-result",
        fields: { id: "part.callID", output: "part.state.output" },
      },
      {
        when: { type: "step_finish" },
        emit: "usage",
        fields: {
          inputTokens: "part.tokens.input",
          outputTokens: "part.tokens.output",
          cachedInputTokens: "part.tokens.cache.read",
          costUsd: "part.cost",
        },
      },
      // Assumed: the step that ends the run reports the reason `stop`; a step that ends in tool calls does not.
      { when: { type: "step_finish", "part.reason": "stop" }, emit: "final" },
      { when: { type: "step_start" }, emit: "ignore" },
      {
        when: { type: "error" },
        emit: "error",
        fields: { text: "error.data.message|error.message|error.name" },
      },
    ],
    final: { from: ["text-all"] },
  },
  failures: [
    {
      pattern: STATUS,
      self_exited_only: true,
      by_capture: { "401": "auth", "403": "auth", "402": "usage-exhausted" },
    },
    { pattern: STATUS, by_capture: { "429": "capacity", "503": "capacity", "529": "capacity" } },
    {
      class: "usage-exhausted",
      self_exited_only: true,
      pattern: atLineStart(
        "insufficient (?:credits?|quota|balance)",
        "quota exceeded",
        "usage limit (?:reached|exceeded)",
      ),
    },
    {
      class: "auth",
      self_exited_only: true,
      pattern: atLineStart(
        "unauthorized",
        "invalid (?:api )?key",
        "authentication (?:failed|error)",
      ),
    },
    {
      class: "capacity",
      pattern: atLineStart(
        "rate limit (?:reached|exceeded)",
        "(?:the )?(?:model|server|service) is overloaded",
        "connection refused",
        "connect ECONNREFUSED",
        "model [^\\n]{0,60}not (?:found|loaded)",
      ),
    },
  ],
};

import type { AdapterSpecInput } from "../spec/schema.js";

/**
 * opencode (`opencode run`), an agent CLI that works with many model
 * providers, including local endpoints. Experimental.
 *
 * The CLI was not installed where this spec was written. The `run` flags
 * come from its documentation; the event shapes, the agent names used for
 * the profiles, and the directories it reads are assumptions. Both profiles
 * therefore declare `prompt-only`. See docs/runners.md.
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
    "read-only": { enforcement: "prompt-only", args: ["--agent", "plan"] },
    "workspace-write": { enforcement: "prompt-only", args: ["--agent", "build", "--auto"] },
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
    subscription: {},
    // No single home variable is documented; the per-user directories are pointed at scratch instead.
    "api-key": {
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
      pattern: "status(?: code)?[^0-9\\n]{0,8}(\\d{3})",
      by_capture: {
        "401": "auth",
        "403": "auth",
        "402": "usage-exhausted",
        "429": "capacity",
        "503": "capacity",
        "529": "capacity",
      },
    },
    {
      class: "usage-exhausted",
      pattern: "insufficient (?:credits?|quota|balance)|quota exceeded|usage limit",
    },
    { class: "auth", pattern: "unauthorized|invalid (?:api )?key|authentication (?:failed|error)" },
    {
      class: "capacity",
      pattern:
        "rate limit|overloaded|connection refused|ECONNREFUSED|model [^\\n]{0,60}not (?:found|loaded)",
    },
  ],
};

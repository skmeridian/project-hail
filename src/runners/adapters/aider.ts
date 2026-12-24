import type { AdapterSpecInput } from "../spec/schema.js";

/**
 * aider (`aider`), an agent CLI that works with many model providers,
 * including local endpoints. Experimental.
 *
 * The CLI was not installed where this spec was written. Every flag used
 * here is in its documented option list; how it behaves with them, and its
 * error wording, are assumptions. Output is plain text with no final-answer
 * marker, so the whole of stdout is the answer and the structured result
 * block inside it is what the host reads. Both profiles declare
 * `prompt-only`. See docs/runners.md.
 *
 * aider normally reads `.aider.conf.yml` and `.env` from the repository
 * root. In a pull request those files are untrusted, so api-key mode points
 * both at empty files in the scratch directory. Its history files are kept
 * out of the workspace in both modes.
 */
export const aider: AdapterSpecInput = {
  command: "aider",
  version_args: ["--version"],
  effort_map: { max: "high" },
  prompt: { via: "file" },
  files: {
    config: { path: "aider/conf.yml", content: "" },
    env: { path: "aider/empty.env", content: "" },
  },
  args: [
    ["--message-file", "{prompt_file}"],
    ["--yes-always", "--no-stream", "--no-pretty", "--no-check-update", "--analytics-disable"],
    ["--no-show-model-warnings", "--no-suggest-shell-commands", "--no-detect-urls"],
    ["--no-gitignore", "--no-restore-chat-history"],
    ["--chat-history-file", "{scratch:aider/chat-history.md}"],
    ["--input-history-file", "{scratch:aider/input-history.txt}"],
    ["--model", "{model}"],
    ["--reasoning-effort", "{effort}"],
    ["{auth}"],
    ["{profile}"],
  ],
  profiles: {
    "read-only": {
      enforcement: "prompt-only",
      args: ["--chat-mode", "ask", "--dry-run", "--no-auto-commits"],
    },
    "workspace-write": { enforcement: "prompt-only", args: ["--auto-commits"] },
  },
  auth: {
    api_key_env: [
      "AIDER_API_KEY",
      "ANTHROPIC_API_KEY",
      "OPENAI_API_KEY",
      "GEMINI_API_KEY",
      "OPENROUTER_API_KEY",
      "DEEPSEEK_API_KEY",
    ],
    // aider has no sign-in of its own: this mode uses the keys in the operator's own aider configuration.
    subscription: {},
    "api-key": { args: ["--config", "{file:config}", "--env-file", "{file:env}"] },
  },
  output: { format: "text", final: { from: ["text-all"] } },
  failures: [
    {
      class: "usage-exhausted",
      pattern: "insufficient_quota|exceeded your current quota|credit balance is too low",
    },
    { class: "auth", pattern: "litellm\\.\\w*AuthenticationError" },
    {
      class: "capacity",
      pattern:
        "litellm\\.\\w*(?:RateLimitError|ServiceUnavailableError|InternalServerError|APIConnectionError)|connection refused",
    },
  ],
};

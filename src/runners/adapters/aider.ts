import type { AdapterSpecInput } from "../spec/schema.js";
import { atLineStart } from "./anchor.js";

const LITELLM = "litellm\\.\\w*";

/**
 * aider (`aider`), an agent CLI that works with many model providers,
 * including local endpoints. Experimental.
 *
 * Every flag used here is in its documented option list. Api-key mode was
 * started with version 0.86.2 against a local stand-in for the model; the
 * error wording is an assumption. Output is plain text with no final-answer
 * marker, so the whole of stdout is the answer and the structured result
 * block inside it is what the host reads. Both profiles declare
 * `prompt-only`. See docs/runners.md.
 *
 * aider reads `.aider.conf.yml`, `.env` and its model files from the
 * repository root. `--config` and `--env-file` add a file and do not replace
 * those, and a pull request controls them: they can name commands to run and
 * the address the key is sent to. No option stops it. Both modes are therefore
 * marked `requires_trusted_repo_config`, and assignment refuses the runner for
 * a pull request whose content is not trusted (a fork, an author who is not on
 * the allowlist). Its history files are kept out of the workspace.
 *
 * stdout is the model's prose, so failures are classified from stderr only.
 * There is no line in the output that marks the final answer while the
 * process is still running (after the answer aider may still apply edits and
 * commit), so the `final` event is emitted when the process has exited.
 */
export const aider: AdapterSpecInput = {
  command: "aider",
  version_args: ["--version"],
  effort_map: { max: "high" },
  prompt: { via: "file" },
  files: {
    // An empty mapping: aider does not start with a file that holds nothing.
    config: { path: "aider/conf.yml", content: "{}\n" },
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
    subscription: { requires_trusted_repo_config: true },
    "api-key": {
      // Files without settings. The checkout's are read as well, hence the mark.
      args: ["--config", "{file:config}", "--env-file", "{file:env}"],
      requires_trusted_repo_config: true,
    },
  },
  output: { format: "text", final: { from: ["text-all"] } },
  failures: [
    {
      class: "usage-exhausted",
      self_exited_only: true,
      streams: ["stderr"],
      pattern: atLineStart(
        `${LITELLM}(?:RateLimitError|BadRequestError|APIError): [^\\n]{0,200}(?:insufficient_quota|exceeded your current quota|credit balance is too low)`,
      ),
    },
    {
      class: "auth",
      self_exited_only: true,
      streams: ["stderr"],
      pattern: atLineStart(`${LITELLM}AuthenticationError`),
    },
    {
      class: "capacity",
      streams: ["stderr"],
      pattern: atLineStart(
        `${LITELLM}(?:RateLimitError|ServiceUnavailableError|InternalServerError|APIConnectionError)`,
      ),
    },
  ],
};

import { formatPath, type ConfigIssue } from "../errors.js";
import type { HailConfig } from "../types.js";

/**
 * One note per agent on the bundled `gemini` adapter that uses a signed-in
 * session: the CLI's own settings have to hold one value, and Hail does not
 * read that file, so it cannot say whether they do.
 */
export function geminiSettingsNotes(config: HailConfig): ConfigIssue[] {
  return Object.entries(config.agents).flatMap(([id, agent]) =>
    agent.type === "cli" && agent.adapter === "gemini" && agent.auth.mode === "subscription"
      ? [
          {
            path: formatPath(["agents", id, "auth", "mode"]),
            message:
              "is subscription: Gemini CLI starts only when security.folderTrust.enabled is false in " +
              ".gemini/settings.json of the worker's GEMINI_CLI_HOME. Hail does not read that file",
          },
        ]
      : [],
  );
}

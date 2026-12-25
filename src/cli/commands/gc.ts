import { loadConfig } from "../../config/load.js";
import type { Command } from "../commands.js";
import { EXIT_FAILURE, EXIT_OK } from "../commands.js";
import { formatCleanup, isComplete, previewCleanup } from "../compose/cleanup.js";
import { reportFailure, runtimeOf } from "./worker.js";

/**
 * `hail gc --dry-run`: prints what cleaning up this host and the database
 * would remove, and why. Removing is not built yet, so the flag is required.
 *
 * Exit codes: 0 when everything could be read, whatever was found; 1 when
 * the command could not start or a part could not be read.
 *
 * Invariants: it changes nothing; the report goes to standard output and
 * structured log lines to standard error.
 */
export const gcCommand: Command = {
  path: ["gc"],
  summary: "Show what cleaning up would remove, and why (with --dry-run; removing is not built)",
  positionals: [],
  flags: [
    { name: "dry-run", kind: "boolean", help: "Change nothing, only report. Required" },
    {
      name: "config",
      kind: "value",
      placeholder: "<file>",
      help: "The configuration file. Omitted: HAIL_CONFIG, HAIL_CONFIG_FILE, then hail.config.yaml",
    },
    {
      name: "schema",
      kind: "value",
      placeholder: "<name>",
      help: "Postgres schema. Omitted: the role's default",
    },
  ],
  run: async (context, args) => {
    if (args.flags["dry-run"] !== true) {
      context.stderr("hail: gc needs --dry-run; this build reports and does not remove\n");
      return EXIT_FAILURE;
    }
    const configPath = args.flags["config"];
    const schema = args.flags["schema"];
    try {
      const { config } = await loadConfig({
        env: context.env,
        files: context.files,
        ...(typeof configPath === "string" ? { path: configPath } : {}),
      });
      const logLine = (line: string): void => {
        context.stderr(`${line}\n`);
      };
      const report = await previewCleanup(
        config,
        { ...runtimeOf(context), logLine },
        typeof schema === "string" ? { schema } : {},
      );
      context.stdout(formatCleanup(report));
      return isComplete(report) ? EXIT_OK : EXIT_FAILURE;
    } catch (error) {
      return reportFailure(context, "gc", error);
    }
  },
};

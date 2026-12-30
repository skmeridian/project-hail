import { loadSiteConfig } from "../compose/siteConfig.js";
import type { Command } from "../commands.js";
import { EXIT_FAILURE, EXIT_OK } from "../commands.js";
import { formatCleanup, isComplete, runCleanup } from "../compose/cleanup.js";
import { formatGoneHost, runHostGone } from "../compose/goneHost.js";
import { reportFailure, runtimeOf } from "./worker.js";

/**
 * `hail gc`: cleans up this host and the database once, and prints what it
 * removed and why. `--dry-run` prints what it would remove and changes nothing.
 * `--host-gone <name>` cleans nothing: it gives up another host by an operator's word.
 *
 * Exit codes: 0 when everything could be read and every removal worked or was
 * left for later on purpose; 1 when the command could not start, a part could
 * not be read or a removal failed (it is tried again by a later pass).
 *
 * Invariants: safe to run late, twice or at the same time on several hosts;
 * the report goes to standard output and structured log lines to standard error.
 */
export const gcCommand: Command = {
  path: ["gc"],
  summary: "Clean up what ended jobs left on this host and in the database (one pass)",
  positionals: [],
  flags: [
    { name: "dry-run", kind: "boolean", help: "Change nothing, only report what would go and why" },
    {
      name: "host-gone",
      kind: "value",
      placeholder: "<name>",
      help: "Clean nothing; give up that host, which will never come back under its name",
    },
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
    const configPath = args.flags["config"];
    const schema = args.flags["schema"];
    const gone = args.flags["host-gone"];
    try {
      const { config } = await loadSiteConfig(runtimeOf(context), {
        ...(typeof configPath === "string" ? { path: configPath } : {}),
        ...(typeof schema === "string" ? { schema } : {}),
      });
      const logLine = (line: string): void => {
        context.stderr(`${line}\n`);
      };
      const runtime = { ...runtimeOf(context), logLine };
      const options = {
        dryRun: args.flags["dry-run"] === true,
        ...(typeof schema === "string" ? { schema } : {}),
      };
      if (typeof gone === "string") {
        context.stdout(formatGoneHost(await runHostGone(config, runtime, { ...options, gone })));
        return EXIT_OK;
      }
      const report = await runCleanup(config, runtime, options);
      context.stdout(formatCleanup(report));
      return isComplete(report) ? EXIT_OK : EXIT_FAILURE;
    } catch (error) {
      return reportFailure(context, "gc", error);
    }
  },
};

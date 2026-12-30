import { loadSiteConfig } from "../compose/siteConfig.js";
import type { Command } from "../commands.js";
import { EXIT_FAILURE, EXIT_OK } from "../commands.js";
import { allDone, runScheduled } from "../compose/scheduled.js";
import { reportFailure, runtimeOf } from "./worker.js";

/**
 * `hail tick`: runs the scheduled work once and exits. Start it from an
 * external timer; one timer per installation is enough, and more do no harm.
 *
 * Exit codes: 0 when every task did its work, 1 when one failed (the others
 * still ran, and the next tick tries again) or the command could not start.
 *
 * Invariant: it only reads the code host; nothing is ever written there.
 */
export const tickCommand: Command = {
  path: ["tick"],
  summary: "Run the scheduled work once: polling, stale jobs, missed closings, database retention",
  positionals: [],
  flags: [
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
    try {
      const { config, origin } = await loadSiteConfig(runtimeOf(context), {
        ...(typeof configPath === "string" ? { path: configPath } : {}),
        ...(typeof schema === "string" ? { schema } : {}),
      });
      const report = await runScheduled(config, runtimeOf(context), {
        origin,
        ...(typeof schema === "string" ? { schema } : {}),
      });
      return allDone(report) ? EXIT_OK : EXIT_FAILURE;
    } catch (error) {
      return reportFailure(context, "tick", error);
    }
  },
};

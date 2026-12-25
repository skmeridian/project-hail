import { loadConfig } from "../../config/load.js";
import type { Command } from "../commands.js";
import { EXIT_FAILURE, EXIT_OK } from "../commands.js";
import { runPollLoop, runPollOnce } from "../compose/scheduled.js";
import { reportFailure, runtimeOf } from "./worker.js";

/**
 * `hail poll --once`: reads recently updated pull requests of the served
 * repositories and queues the jobs their changes call for, then exits. For
 * an installation the code host cannot reach with webhooks; run it from an
 * external timer. Without `--once` it repeats at `forges.*.polling.interval`
 * until asked to stop, and then exits with 0 whatever single passes did.
 *
 * Exit codes with `--once`: 0 when every repository was polled or left for later because
 * of a rate limit, 1 when one could not be read or the command could not start.
 *
 * Invariant: it only reads the code host; nothing is ever written there.
 */
export const pollCommand: Command = {
  path: ["poll"],
  summary: "Queue jobs for changes on polled repositories, once or at an interval",
  positionals: [],
  flags: [
    { name: "once", kind: "boolean", help: "One pass, then exit. Omitted: repeat until stopped" },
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
      const { config } = await loadConfig({
        env: context.env,
        files: context.files,
        ...(typeof configPath === "string" ? { path: configPath } : {}),
      });
      const options = typeof schema === "string" ? { schema } : {};
      if (args.flags["once"] !== true) {
        await runPollLoop(config, runtimeOf(context), options);
        return EXIT_OK;
      }
      const report = await runPollOnce(config, runtimeOf(context), options);
      const failed = report.tasks.some((task) => (task.counts?.["failed"] ?? 0) > 0);
      return report.ok && !failed ? EXIT_OK : EXIT_FAILURE;
    } catch (error) {
      return reportFailure(context, "poll", error);
    }
  },
};

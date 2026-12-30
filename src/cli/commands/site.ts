import { loadConfig } from "../../config/load.js";
import type { Command } from "../commands.js";
import { EXIT_FAILURE, EXIT_OK } from "../commands.js";
import { runSite } from "../compose/site.js";
import { portOf } from "./ports.js";
import { reportFailure, runtimeOf } from "./worker.js";

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 8081;

/** `hail site`: serves the local status page until stopped. */
export const siteCommand: Command = {
  path: ["site"],
  summary: "Serve the status site until stopped",
  positionals: [],
  flags: [
    {
      name: "host",
      kind: "value",
      placeholder: "<address>",
      help: `Listen address. Default ${DEFAULT_HOST}`,
    },
    {
      name: "port",
      kind: "value",
      placeholder: "<number>",
      help: `Listen port. Default ${String(DEFAULT_PORT)}`,
    },
    { name: "config", kind: "value", placeholder: "<file>", help: "Configuration file" },
  ],
  run: async (context, args) => {
    const host = args.flags["host"];
    const portText = args.flags["port"];
    const configPath = args.flags["config"];
    const port = typeof portText === "string" ? portOf(portText) : DEFAULT_PORT;
    if (port === null) {
      context.stderr("hail: --port needs a number from 0 to 65535\n");
      return EXIT_FAILURE;
    }
    try {
      const { config, raw } = await loadConfig({
        env: context.env,
        files: context.files,
        ...(typeof configPath === "string" ? { path: configPath } : {}),
      });
      await runSite(config, raw, runtimeOf(context), {
        host: typeof host === "string" ? host : DEFAULT_HOST,
        port,
      });
      return EXIT_OK;
    } catch (error) {
      return reportFailure(context, "site", error);
    }
  },
};

import { loadSiteConfig } from "../compose/siteConfig.js";
import type { Command } from "../commands.js";
import { EXIT_FAILURE, EXIT_OK } from "../commands.js";
import { runServe } from "../compose/serve.js";
import { metricsPortOf, portOf } from "./ports.js";
import { reportFailure, runtimeOf } from "./worker.js";

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 8080;

/**
 * `hail serve`: receives webhooks at `/webhook/<forge id>` and queues jobs.
 * It runs none of them; a worker does.
 *
 * Exit codes: 0 after a stop request, 1 when it could not start.
 *
 * Invariant: it listens on this machine only unless `--host` says otherwise.
 * It speaks plain HTTP, so something that ends TLS belongs in front of it.
 */
export const serveCommand: Command = {
  path: ["serve"],
  summary: "Receive webhooks and queue jobs, until stopped",
  positionals: [],
  flags: [
    {
      name: "host",
      kind: "value",
      placeholder: "<address>",
      help: `The address to listen on. Default ${DEFAULT_HOST}; a container needs 0.0.0.0`,
    },
    {
      name: "port",
      kind: "value",
      placeholder: "<number>",
      help: `The port to listen on. Default ${String(DEFAULT_PORT)}`,
    },
    {
      name: "metrics-port",
      kind: "value",
      placeholder: "<number>",
      help: "The port of the metrics endpoint, for a second process on one host. Omitted: the configured one",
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
    const { host, port: portText, config: configPath, schema } = args.flags;
    const port = typeof portText === "string" ? portOf(portText) : DEFAULT_PORT;
    if (port === null) {
      context.stderr("hail: --port needs a number from 0 to 65535\n");
      return EXIT_FAILURE;
    }
    const metricsPort = metricsPortOf(context, args.flags["metrics-port"]);
    if (metricsPort === null) return EXIT_FAILURE;
    try {
      const site = await loadSiteConfig(runtimeOf(context), {
        ...(typeof configPath === "string" ? { path: configPath } : {}),
        ...(typeof schema === "string" ? { schema } : {}),
      });
      await runServe(site.config, runtimeOf(context), {
        ...{
          follow: site,
          site,
          port,
          host: typeof host === "string" ? host : DEFAULT_HOST,
        },
        ...(typeof schema === "string" ? { schema } : {}),
        ...metricsPort,
      });
      return EXIT_OK;
    } catch (error) {
      return reportFailure(context, "serve", error);
    }
  },
};

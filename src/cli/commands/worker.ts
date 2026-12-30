import path from "node:path";

import { startWarnings } from "../../config/check.js";
import { ConfigError, formatIssues } from "../../config/errors.js";
import { agentWorkerAdvice, stagesOf } from "../../config/stages.js";
import type { JobNeed } from "../../core/types.js";
import { tryParseDuration } from "../../util/duration.js";
import { SecretError } from "../../secrets/index.js";
import type { CliContext, Command } from "../commands.js";
import { EXIT_FAILURE, EXIT_OK } from "../commands.js";
import { composeWorker } from "../compose/root.js";
import { loadSiteConfig } from "../compose/siteConfig.js";
import { ComposeError } from "../compose/runtime.js";
import type { HostRuntime } from "../compose/runtime.js";
import { describeFailure } from "./migrate.js";
import { metricsPortOf } from "./ports.js";

const MODES = ["loop", "once", "drain"] as const;

/** What each `--capabilities` value lets the worker claim. `short` needs no file system and no agent. */
const CAPABILITIES: Readonly<Record<string, readonly JobNeed[]>> = {
  short: [],
  agent: ["workspace", "agent"],
};

/** Ends that mean the worker did what it was asked. Anything else exits 1. */
const CLEAN_ENDS: ReadonlySet<string> = new Set([
  "stopped",
  "drain-requested",
  "once",
  "idle",
  "drained",
  "deadline",
]);

/** The host runtime a command hands to the composition root: the context, with log lines on standard output. */
export function runtimeOf(context: CliContext): HostRuntime {
  return {
    env: context.env,
    files: context.files,
    fetch: context.fetch,
    clock: context.clock,
    connectDb: context.connectDb,
    readMigrations: context.readMigrations,
    hostname: context.hostname,
    pid: context.pid,
    platform: context.platform,
    logLine: (line) => {
      context.stdout(`${line}\n`);
    },
    onStop: context.onStop,
    ...(context.logOutput === undefined ? {} : { logOutput: context.logOutput }),
  };
}

/**
 * Says why a composed command stopped, and returns its exit code. A
 * configuration problem and a refusal name settings; anything unexpected is
 * reported by error class only, never by its message.
 */
export function reportFailure(context: CliContext, command: string, error: unknown): number {
  if (error instanceof ConfigError) {
    context.stderr(`hail: ${formatIssues(error.issues)}\n`);
  } else if (error instanceof ComposeError || error instanceof SecretError) {
    // Both are written to be printed: they name a setting or a declared secret, never a value.
    context.stderr(`hail: ${command} cannot start: ${error.message}\n`);
  } else {
    context.stderr(`hail: ${command} failed (${describeFailure(error)})\n`);
  }
  return EXIT_FAILURE;
}

/**
 * `hail worker`: claims jobs from Postgres and runs them through the
 * composed handlers. `--mode once` claims at most one job and exits, `drain`
 * runs until nothing is runnable, `loop` runs until asked to stop. With
 * `--time-limit` each mode also stops claiming what no longer fits.
 *
 * Exit codes: 0 when the worker ended as asked (including "nothing to do"),
 * 1 when it could not be composed or ended on an error.
 *
 * Invariants: structured log lines go to standard output and warnings to
 * standard error; a refusal names settings and never a value; an unexpected
 * failure is reported by error class only.
 */
export const workerCommand: Command = {
  path: ["worker"],
  summary: "Claim jobs from the queue and run them",
  positionals: [],
  flags: [
    {
      name: "mode",
      kind: "value",
      choices: MODES,
      help: "loop, once (one job) or drain (until empty)",
    },
    {
      name: "capabilities",
      kind: "value",
      choices: Object.keys(CAPABILITIES),
      help: "short (default): jobs that need no workspace. agent: also workspace and agent jobs",
    },
    {
      name: "time-limit",
      kind: "value",
      placeholder: "<duration>",
      help: "The host ends this process after this time, counted from its start: claim only what fits",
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
    const mode = MODES.find((candidate) => candidate === args.flags["mode"]);
    if (mode === undefined) {
      context.stderr("hail: worker needs --mode loop, once or drain\n");
      return EXIT_FAILURE;
    }
    const limit = args.flags["time-limit"];
    const limitMs = typeof limit === "string" ? tryParseDuration(limit) : undefined;
    if (limitMs === null) {
      context.stderr("hail: --time-limit needs a duration such as 15m, 90m or 6h\n");
      return EXIT_FAILURE;
    }
    const metricsPort = metricsPortOf(context, args.flags["metrics-port"]);
    if (metricsPort === null) return EXIT_FAILURE;
    const configPath = args.flags["config"];
    const schema = args.flags["schema"];
    try {
      const loaded = await loadSiteConfig(runtimeOf(context), {
        ...(typeof configPath === "string" ? { path: configPath } : {}),
        ...(typeof schema === "string" ? { schema } : {}),
      });
      const { config, origin } = loaded;
      const wanted = CAPABILITIES[String(args.flags["capabilities"] ?? "short")] ?? [];
      const refused = loaded.state === "refused";
      // With the file alone an agent could cost more, or ask a person less, than somebody has set.
      const capabilities = refused ? wanted.filter((need) => need !== "agent") : wanted;
      if (refused) {
        context.stderr(
          "hail: WARNING: changes made on the website do not fit, so this worker starts no agent. " +
            "Run hail config check --stored\n",
        );
      }
      const worker = await composeWorker(config, runtimeOf(context), {
        mode,
        capabilities: new Set(capabilities),
        version: context.version,
        warn: context.stderr,
        configOrigin: origin,
        site: loaded,
        ...(origin.kind === "file" ? { configDir: path.dirname(path.resolve(origin.path)) } : {}),
        ...(typeof schema === "string" ? { schema } : {}),
        ...(limitMs === undefined ? {} : { timeLimit: { startedAt: context.startedAt, limitMs } }),
        ...metricsPort,
      });
      if (!wanted.includes("agent")) {
        for (const advice of agentWorkerAdvice(Object.values(config.repos).map(stagesOf))) {
          context.stderr(`hail: WARNING: this worker takes no agent jobs. ${advice}\n`);
        }
      }
      for (const { path: setting, message } of startWarnings(config)) {
        context.stderr(`hail: WARNING: ${setting}: ${message}\n`);
      }
      const summary = await worker.run();
      // A job that ended failed is a failure of this run: a scheduler that starts one worker per job must see it.
      return CLEAN_ENDS.has(summary.end) && summary.failed === 0 ? EXIT_OK : EXIT_FAILURE;
    } catch (error) {
      return reportFailure(context, "worker", error);
    }
  },
};

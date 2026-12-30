import path from "node:path";

import { checkConfig, formatConfigCheck } from "../../config/check.js";
import { ConfigError, formatIssues } from "../../config/errors.js";
import {
  DEFAULT_FILE,
  ENV_FILE,
  ENV_INLINE,
  chooseOrigin,
  decodeInline,
} from "../../config/load.js";
import type { ConfigOrigin } from "../../config/load.js";
import { parseConfigText } from "../../config/parse.js";
import { quoteArg } from "../args.js";
import type { CliContext, Command } from "../commands.js";
import { EXIT_FAILURE, EXIT_OK } from "../commands.js";
import { formatMachine, machineFindings } from "../compose/machineCheck.js";
import type { MachineFindings } from "../compose/machineCheck.js";
import { formatOnline, onlineFindings } from "../compose/onlineCheck.js";
import type { OnlineFindings } from "../compose/onlineCheck.js";
import { staffingOf } from "../compose/staffing.js";
import { checkStored } from "./configSite.js";
import { reportFailure } from "./worker.js";

/**
 * Says where the configuration was read from. It names the source and never
 * its content: a path that came from the environment is reported as the
 * variable's name, because environment values are never printed.
 */
function describeOrigin(origin: ConfigOrigin): string {
  if (origin.kind === "env") return `environment variable ${origin.name} (${origin.encoding})`;
  if (origin.chosenBy === "env") return `the file named by ${ENV_FILE}`;
  if (origin.chosenBy === "default") return `${DEFAULT_FILE} in the working directory`;
  return `file ${quoteArg(origin.path)}`;
}

/**
 * Reads the configuration text from where the loader would read it: the path
 * on the command line, else the environment, else the default file.
 *
 * @throws {ConfigError} if the source is ambiguous or cannot be read.
 */
async function readSource(
  context: CliContext,
  path: string | undefined,
): Promise<{ readonly text: string; readonly origin: ConfigOrigin }> {
  const origin = chooseOrigin(
    path === undefined ? { env: context.env } : { path, env: context.env },
  );
  if (origin.kind === "env") {
    return { text: decodeInline(context.env[ENV_INLINE] ?? "").text, origin };
  }
  try {
    return { text: await context.files.readText(origin.path), origin };
  } catch {
    // The system's error text can carry a path the operator did not type; name the source instead.
    throw new ConfigError([{ path: "", message: `cannot read ${describeOrigin(origin)}` }]);
  }
}

/**
 * `hail config check`: validates a configuration exactly as the loader does
 * and prints the effective settings of the installation and of every
 * repository.
 *
 * Exit codes: 0 when the configuration loads and nothing in it keeps
 * `hail worker` from starting (and, with `--strict`, it has no warnings),
 * 1 otherwise and when it cannot be read.
 *
 * With `--online` it also asks the code hosts what only they know (see
 * `trialFindings`): reads only, with the configured credentials. What would
 * keep Hail from working on a repository then exits 1. Without the flag no
 * secret is resolved and nothing is sent.
 *
 * With `--here` it also looks at this machine as the one a worker with agents
 * will run on (see `machineFindings`). Without the flag nothing that depends on
 * the machine (variables, directories, programs) is looked at.
 *
 * Invariant: prints no secret-like value. The report comes from
 * `checkConfig`, which hides them; this command adds only the name of the
 * source.
 */
export const configCheckCommand: Command = {
  path: ["config", "check"],
  summary: "Validate a configuration and print its effective settings",
  positionals: [
    {
      name: "file",
      required: false,
      help: "The configuration file. Omitted: HAIL_CONFIG, HAIL_CONFIG_FILE, then hail.config.yaml",
    },
  ],
  flags: [
    { name: "strict", kind: "boolean", help: "Exit 1 when there are warnings" },
    {
      name: "stored",
      kind: "boolean",
      help: "Show only the settings that were changed on the website. Needs the database",
    },
    { name: "schema", kind: "value", placeholder: "<name>", help: "Postgres schema, for --stored" },
    {
      name: "online",
      kind: "boolean",
      help: "Also ask the code hosts whether Hail could work there (reads only, with the configured credentials)",
    },
    {
      name: "here",
      kind: "boolean",
      help: "Also look whether this machine has what a worker with agents needs: its directories, the agent programs and their sign-in",
    },
  ],
  run: async (context, args) => {
    if (args.flags["stored"] === true) {
      const [file, schema] = [args.positionals["file"], args.flags["schema"]];
      return checkStored(context, {
        ...(file === undefined ? {} : { path: file }),
        ...(typeof schema === "string" ? { schema } : {}),
      });
    }
    let source: Awaited<ReturnType<typeof readSource>>;
    try {
      source = await readSource(context, args.positionals["file"]);
    } catch (error) {
      if (!(error instanceof ConfigError)) throw error;
      context.stderr(`hail: ${formatIssues(error.issues)}\n`);
      return EXIT_FAILURE;
    }
    const { origin, text } = source;
    const check = checkConfig(text, staffingOf);
    context.stdout(`checked ${describeOrigin(origin)}\n${formatConfigCheck(check)}`);
    if (!check.ok) return EXIT_FAILURE;
    let machine: MachineFindings = { problems: [], warnings: [] };
    if (args.flags["here"] === true) {
      const configDir = origin.kind === "file" ? path.dirname(path.resolve(origin.path)) : ".";
      machine = await machineFindings(parseConfigText(text), { ...context, configDir });
      context.stdout(formatMachine(machine));
    }
    let online: OnlineFindings = { problems: [], warnings: [], notes: [] };
    if (args.flags["online"] === true) {
      try {
        online = await onlineFindings(parseConfigText(text), context);
      } catch (error) {
        return reportFailure(context, "config check --online", error);
      }
      context.stdout(formatOnline(online));
    }
    const problems = check.startProblems.length + machine.problems.length + online.problems.length;
    if (problems > 0) return EXIT_FAILURE;
    const warnings = check.warnings.length + machine.warnings.length + online.warnings.length;
    return args.flags["strict"] === true && warnings > 0 ? EXIT_FAILURE : EXIT_OK;
  },
};

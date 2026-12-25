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
import { onlineFindings } from "../compose/onlineCheck.js";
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
 * With `--online` it also asks the code hosts what only they know: which
 * checks they require, and whether Hail can read that. Without it no secret
 * is resolved and nothing is sent.
 *
 * Exit codes: 0 when the configuration loads (and, with `--strict`, has no
 * warnings), 1 when it does not load, cannot be read or, with `--online`, a
 * code host could not be set up.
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
      name: "online",
      kind: "boolean",
      help: "Also ask the code hosts which checks they require (reads only, with the configured credentials)",
    },
  ],
  run: async (context, args) => {
    let source: Awaited<ReturnType<typeof readSource>>;
    try {
      source = await readSource(context, args.positionals["file"]);
    } catch (error) {
      if (!(error instanceof ConfigError)) throw error;
      context.stderr(`hail: ${formatIssues(error.issues)}\n`);
      return EXIT_FAILURE;
    }
    let check = checkConfig(source.text);
    if (check.ok && args.flags["online"] === true) {
      try {
        const found = await onlineFindings(parseConfigText(source.text), context);
        check = {
          ...check,
          warnings: [...check.warnings, ...found.warnings],
          notes: [...check.notes, ...found.notes],
        };
      } catch (error) {
        return reportFailure(context, "config check --online", error);
      }
    }
    context.stdout(`checked ${describeOrigin(source.origin)}\n${formatConfigCheck(check)}`);
    if (!check.ok) return EXIT_FAILURE;
    return args.flags["strict"] === true && check.warnings.length > 0 ? EXIT_FAILURE : EXIT_OK;
  },
};

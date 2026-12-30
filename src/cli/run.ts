/**
 * Pure command-line logic: takes arguments and a context, returns an exit
 * code. All process-level IO lives in `main.ts` so this stays unit-testable.
 */
import { parseArgs, quoteArg } from "./args.js";
import {
  EXIT_FAILURE,
  EXIT_OK,
  EXIT_USAGE,
  commandHelp,
  commandsUnder,
  findCommand,
  helpText,
} from "./commands.js";
import type { CliContext, Command } from "./commands.js";
import { breakerClearCommand, breakerListCommand } from "./commands/breaker.js";
import { decisionsCommand } from "./commands/decisions.js";
import { decisionsShowCommand } from "./commands/decisionsShow.js";
import { doctorCommand } from "./commands/doctor.js";
import { reportCommand } from "./commands/report.js";
import { statusCommand } from "./commands/status.js";
import { publishStatusCommand } from "./commands/publishStatus.js";
import { configCheckCommand } from "./commands/configCheck.js";
import { configResetWebsiteCommand } from "./commands/configSite.js";
import { gcCommand } from "./commands/gc.js";
import {
  killSwitchOffCommand,
  killSwitchOnCommand,
  killSwitchStatusCommand,
} from "./commands/killSwitch.js";
import { logCommand } from "./commands/log.js";
import { migrateCommand } from "./commands/migrate.js";
import { patchExportCommand, patchListCommand } from "./commands/patch.js";
import { pollCommand } from "./commands/poll.js";
import { repoConfirmCommand, repoListCommand } from "./commands/repo.js";
import { runsCommand } from "./commands/runs.js";
import { serveCommand } from "./commands/serve.js";
import { siteCommand } from "./commands/site.js";
import { tickCommand } from "./commands/tick.js";
import { workerCommand } from "./commands/worker.js";

export { EXIT_FAILURE, EXIT_OK, EXIT_USAGE } from "./commands.js";
export type { CliContext } from "./commands.js";

/** Every command `hail` has. A command is added here in the pull request that makes it work. */
export const COMMANDS: readonly Command[] = [
  configCheckCommand,
  configResetWebsiteCommand,
  doctorCommand,
  reportCommand,
  migrateCommand,
  pollCommand,
  gcCommand,
  serveCommand,
  siteCommand,
  breakerListCommand,
  breakerClearCommand,
  decisionsCommand,
  decisionsShowCommand,
  runsCommand,
  logCommand,
  statusCommand,
  publishStatusCommand,
  killSwitchStatusCommand,
  killSwitchOnCommand,
  killSwitchOffCommand,
  repoListCommand,
  repoConfirmCommand,
  tickCommand,
  patchListCommand,
  patchExportCommand,
  workerCommand,
];

function usageError(context: CliContext, message: string, hint: string): number {
  context.stderr(`hail: ${message}\n`);
  context.stderr(`Run \`${hint}\` for usage.\n`);
  return EXIT_USAGE;
}

/**
 * Runs the command line.
 *
 * Invariant: nothing printed here repeats an option's value or an
 * environment value. An unknown word is echoed quoted and cut short; an
 * unknown option is echoed by name only.
 *
 * @param argv Arguments after the program name (that is, `process.argv.slice(2)`).
 * @param context Output sinks, the environment and the file system.
 * @param commands The command table; the default is every command that exists.
 * @returns The process exit code.
 */
export async function runCli(
  argv: readonly string[],
  context: CliContext,
  commands: readonly Command[] = COMMANDS,
): Promise<number> {
  const first = argv[0];

  if (first === undefined || first === "--help" || first === "-h" || first === "help") {
    context.stdout(helpText(context.version, commands));
    return EXIT_OK;
  }
  if (first === "--version" || first === "-V") {
    context.stdout(`hail ${context.version}\n`);
    return EXIT_OK;
  }
  if (first.startsWith("-")) {
    const name = first.includes("=") ? first.slice(0, first.indexOf("=")) : first;
    return usageError(context, `unknown option ${quoteArg(name)}`, "hail --help");
  }

  const found = findCommand(commands, argv);
  if (found === null) {
    const group = commandsUnder(commands, first);
    if (group.length > 0) {
      const names = group.map((command) => command.path.join(" ")).join(", ");
      return usageError(context, `incomplete command; did you mean: ${names}`, "hail --help");
    }
    return usageError(context, `unknown command ${quoteArg(first)}`, "hail --help");
  }

  const { command, rest } = found;
  const hint = `hail ${command.path.join(" ")} --help`;
  const parsed = parseArgs(command, rest);
  if (!parsed.ok) return usageError(context, parsed.message, hint);
  if (parsed.args.help) {
    context.stdout(commandHelp(command));
    return EXIT_OK;
  }
  try {
    return await command.run(context, parsed.args);
  } catch (error) {
    // An unexpected failure: say which kind, never the message, which may quote data.
    const kind = error instanceof Error ? error.name : "unknown error";
    context.stderr(`hail: ${command.path.join(" ")} failed unexpectedly (${kind})\n`);
    return EXIT_FAILURE;
  }
}

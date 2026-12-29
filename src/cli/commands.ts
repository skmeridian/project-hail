import type { OutputWatch } from "./closedPipe.js";
import type { ConfigEnv, ConfigFiles } from "../config/load.js";
import type { ConnectOptions, Db } from "../core/db.js";
import type { Migration } from "../core/migrate.js";
import type { Clock } from "../core/types.js";
import type { FetchFn } from "../forge/transport.js";
import type { CloneProbe } from "./compose/cloneProbe.js";
import type { ArgSpec, ParsedArgs } from "./args.js";

/** Exit code for a successful run. */
export const EXIT_OK = 0;
/** Exit code for a command that ran and reports a failure (an invalid configuration, a failed job). */
export const EXIT_FAILURE = 1;
/** Exit code for a usage error (unknown command or option). */
export const EXIT_USAGE = 2;

/**
 * Everything a command may touch. Commands never reach for `process`: the
 * environment, the file system and the output sinks arrive here, so every
 * command runs in a unit test with fakes.
 *
 * Invariant: `env` is a lookup of names. A command reads a value from it only
 * to use it, and never prints one.
 */
export interface CliContext {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  readonly env: ConfigEnv;
  readonly files: ConfigFiles;
  /** Writes a new file; false when something is there already, which then stays as it is. */
  readonly createFile: (target: string, bytes: Uint8Array) => Promise<boolean>;
  /** The bytes of a file from an offset to its present end; null when there is no such file. */
  readonly readFrom: (target: string, offset: number) => Promise<Uint8Array | null>;
  /** Opens a database pool. Lazy: nothing connects until the first statement. */
  readonly connectDb: (options: ConnectOptions) => Db;
  /** Reads the migrations shipped with this build. */
  readonly readMigrations: () => Promise<Migration[]>;
  /** The network. Injected, so a command never opens a socket in a test. */
  readonly fetch: FetchFn;
  /** Asks a remote with git whether it can be read. It changes nothing and writes no file. */
  readonly probeClone: CloneProbe;
  readonly clock: Clock;
  /** When this process started, which is earlier than the first read of the clock. */
  readonly startedAt: Date;
  /** This host's name and process id, for the worker id. */
  readonly hostname: string;
  readonly pid: number;
  readonly platform: NodeJS.Platform;
  /** `process.arch`. A command prints it only after checking it is a known token. */
  readonly arch: string;
  /** `process.versions.node`. A command prints it only when it is digits and dots. */
  readonly node: string;
  /** Registers a listener for stop requests (interrupt, terminate). @returns a function that removes it. */
  readonly onStop: (listener: () => void) => () => void;
  /** The log's own output. Absent: every line arrives. */
  readonly logOutput?: Pick<OutputWatch, "settled" | "logLost">;
  /** The version string to report. */
  readonly version: string;
}

/** One `hail` command. */
export interface Command extends ArgSpec {
  /** The words that select it, such as `["config", "check"]`. */
  readonly path: readonly string[];
  /** One line for the command list. */
  readonly summary: string;
  /** Runs the command and returns the process exit code. */
  readonly run: (context: CliContext, args: ParsedArgs) => Promise<number>;
}

/**
 * Finds the command the leading words of `argv` name, preferring the longest
 * path, and returns it with the arguments that follow.
 */
export function findCommand(
  commands: readonly Command[],
  argv: readonly string[],
): { readonly command: Command; readonly rest: readonly string[] } | null {
  const matches = commands
    .filter((command) => command.path.every((word, index) => argv[index] === word))
    .sort((a, b) => b.path.length - a.path.length);
  const command = matches[0];
  return command === undefined ? null : { command, rest: argv.slice(command.path.length) };
}

/** The commands whose path starts with `word`: what to suggest after an incomplete `hail config`. */
export function commandsUnder(commands: readonly Command[], word: string): readonly Command[] {
  return commands.filter((command) => command.path[0] === word);
}

function usageOf(command: Command): string {
  const positionals = command.positionals.map((positional) =>
    positional.required ? `<${positional.name}>` : `[<${positional.name}>]`,
  );
  const options = command.flags.length > 0 ? ["[options]"] : [];
  return ["hail", ...command.path, ...positionals, ...options].join(" ");
}

function column(rows: readonly (readonly [string, string])[]): string[] {
  const width = Math.max(0, ...rows.map(([left]) => left.length));
  return rows.map(([left, right]) => `  ${left.padEnd(width)}  ${right}`);
}

/** The help text of the whole command line: only commands that exist are listed. */
export function helpText(version: string, commands: readonly Command[]): string {
  return [
    `hail ${version} - HAIL: Human AI Loop`,
    "",
    "Drives pull requests through a loop of AI coding agents and human gates.",
    "",
    "Status: pre-alpha. Only the commands listed here exist.",
    "",
    "Usage:",
    ...column([
      ...commands.map((command) => [usageOf(command), command.summary] as const),
      ["hail <command> --help", "Describe one command"],
      ["hail --version", "Print the version and exit"],
      ["hail --help", "Print this help and exit"],
    ]),
    "",
    "Project: https://github.com/skmeridian/project-hail",
    "",
  ].join("\n");
}

/** The help text of one command. */
export function commandHelp(command: Command): string {
  const lines = [`Usage: ${usageOf(command)}`, "", command.summary];
  if (command.positionals.length > 0) {
    lines.push(
      "",
      "Arguments:",
      ...column(command.positionals.map((p) => [`<${p.name}>`, p.help] as const)),
    );
  }
  if (command.flags.length > 0) {
    lines.push(
      "",
      "Options:",
      ...column(
        command.flags.map((flag) => {
          const value =
            flag.kind === "value"
              ? ` ${flag.placeholder ?? flag.choices?.join("|") ?? "<value>"}`
              : "";
          return [`--${flag.name}${value}`, flag.help] as const;
        }),
      ),
    );
  }
  return `${lines.join("\n")}\n`;
}

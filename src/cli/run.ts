/**
 * Pure command-line logic: takes arguments and output sinks, returns an exit
 * code. All process-level IO lives in `main.ts` so this stays unit-testable.
 */

/** Output sinks for the command line. */
export interface CliIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

/** Exit code for a successful run. */
export const EXIT_OK = 0;
/** Exit code for a usage error (unknown command or option). */
export const EXIT_USAGE = 2;

/** Builds the help text. */
export function helpText(version: string): string {
  return [
    `hail ${version} - HAIL: Human AI Loop`,
    "",
    "Drives pull requests through a loop of AI coding agents and human gates.",
    "",
    "Status: pre-alpha. No commands are implemented yet.",
    "",
    "Usage:",
    "  hail --version    Print the version and exit",
    "  hail --help       Print this help and exit",
    "",
    "Project: https://github.com/skmeridian/project-hail",
    "",
  ].join("\n");
}

/**
 * Runs the command line.
 *
 * @param argv Arguments after the program name (that is, `process.argv.slice(2)`).
 * @param version Version string to report.
 * @param io Output sinks.
 * @returns The process exit code.
 */
export function runCli(argv: readonly string[], version: string, io: CliIo): number {
  const first = argv[0];

  if (first === undefined || first === "--help" || first === "-h" || first === "help") {
    io.stdout(helpText(version));
    return EXIT_OK;
  }

  if (first === "--version" || first === "-V") {
    io.stdout(`hail ${version}\n`);
    return EXIT_OK;
  }

  // Arguments are echoed JSON-quoted so control characters cannot alter the terminal.
  io.stderr(`hail: unknown command or option ${JSON.stringify(first)}\n`);
  io.stderr("Run `hail --help` for usage.\n");
  return EXIT_USAGE;
}

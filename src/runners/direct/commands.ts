import { killReasonOf, type ProcessHost } from "../types.js";
import { ToolError, type CommandResult } from "./toolHost.js";

/** One allow-list entry: a command and the arguments its invocation must start with. */
export interface AllowedCommand {
  /** The exact command name the model must give, such as `git`. */
  readonly command: string;
  /** Leading arguments that must match exactly, such as `["commit"]`. Empty: any arguments. */
  readonly args?: readonly string[];
}

/** Renders an allow-list entry for the tool description. Pure. */
export function describeCommand(entry: AllowedCommand): string {
  return [entry.command, ...(entry.args ?? [])].join(" ");
}

/** Where and how an allow-listed command runs. */
export interface CommandRunSettings {
  /** The allow-list for this run. Empty: every command is refused. */
  readonly allowed: readonly AllowedCommand[];
  /** Starts the process. Absent: every command is refused. */
  readonly processHost: ProcessHost | undefined;
  /** The real workspace root; the only working directory a command gets. */
  readonly cwd: string;
  /** The complete environment of the child. Nothing is inherited. */
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly maxOutputChars: number;
}

/**
 * Runs one model-requested command if, and only if, it matches an allow-list
 * entry: the command name exactly and the entry's leading arguments exactly.
 *
 * The command that is started is the allow-list's own string, never the
 * model's, and the arguments go to the process host as an array, so nothing
 * is interpreted by a shell. Output from both streams is capped; the cap is
 * reported, not hidden. An abort propagates as the signal's own error.
 */
export async function runAllowedCommand(
  input: { readonly command: string; readonly args: readonly string[] },
  signal: AbortSignal,
  settings: CommandRunSettings,
): Promise<CommandResult> {
  const args: readonly string[] = input.args;
  if (
    typeof input.command !== "string" ||
    !Array.isArray(input.args) ||
    args.some((arg) => typeof arg !== "string" || arg.includes("\0"))
  ) {
    throw new ToolError("invalid-input", "command must be a string and args an array of strings");
  }
  const entry = settings.allowed.find(
    (candidate) =>
      candidate.command === input.command &&
      (candidate.args ?? []).every((arg, index) => args[index] === arg),
  );
  if (settings.processHost === undefined || entry === undefined) {
    throw new ToolError(
      "not-allowed",
      settings.allowed.length === 0 || settings.processHost === undefined
        ? "no commands are available in this run"
        : `that command is not allowed; allowed: ${settings.allowed.map(describeCommand).join("; ")}`,
    );
  }
  const child = settings.processHost.spawn({
    command: entry.command,
    args: [...args],
    cwd: settings.cwd,
    env: settings.env,
    limits: {
      wallClockMs: settings.timeoutMs,
      maxStdoutBytes: settings.maxOutputChars * 4,
      maxStderrBytes: settings.maxOutputChars * 4,
    },
    signal,
  });
  let output = "";
  let truncated = false;
  const collect = (line: string): void => {
    if (output.length + line.length + 1 > settings.maxOutputChars) {
      truncated = true;
      return;
    }
    output += `${line}\n`;
  };
  child.onStdoutLine(collect);
  child.onStderrLine(collect);
  const exit = await child.exited;
  signal.throwIfAborted();
  if (exit.launchError !== undefined) {
    throw new ToolError("failed", `the command could not be started: ${entry.command}`);
  }
  return {
    exitCode: exit.exitCode,
    output,
    truncated: truncated || exit.stdoutTruncated || exit.stderrTruncated === true,
    timedOut: killReasonOf(exit) === "timeout",
  };
}

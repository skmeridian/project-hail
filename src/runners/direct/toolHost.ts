/**
 * Why a tool call was refused or failed. The code is for tests and logs; the
 * message is what the model reads, so it says what to do differently.
 */
export type ToolErrorCode =
  /** The arguments were missing, of the wrong type or out of range. */
  | "invalid-input"
  /** The path leaves the workspace, by `..`, an absolute path or a symbolic link. */
  | "outside-workspace"
  /** The path is inside the workspace but off limits (version-control metadata, a dependency store, a hard-linked file). */
  | "forbidden-path"
  | "not-found"
  /** The tool or the command is not available under this run's profile. */
  | "not-allowed"
  | "too-large"
  | "failed";

/** A tool call the host refused or could not complete. Reported to the model as an error result; never thrown out of a run. */
export class ToolError extends Error {
  readonly code: ToolErrorCode;

  constructor(code: ToolErrorCode, message: string) {
    super(message);
    this.name = "ToolError";
    this.code = code;
  }
}

/** Part of a text file. Lines are numbered from 1. */
export interface ReadFileResult {
  readonly text: string;
  readonly firstLine: number;
  readonly lastLine: number;
  readonly totalLines: number;
  /** True when lines or characters were left out to stay under the output cap. */
  readonly truncated: boolean;
}

/** One directory entry. */
export interface DirEntry {
  readonly name: string;
  readonly kind: "file" | "dir" | "other";
}

/** One line that contained the search text. */
export interface SearchMatch {
  /** Workspace-relative, with forward slashes on every operating system. */
  readonly path: string;
  readonly line: number;
  readonly text: string;
}

/** How an allow-listed command ended. */
export interface CommandResult {
  readonly exitCode: number | null;
  /** Standard output and standard error, interleaved by arrival, capped. */
  readonly output: string;
  readonly truncated: boolean;
  readonly timedOut: boolean;
}

/**
 * The tools a model may ask for, executed by the HOST inside one workspace.
 * The model is given no shell, no credential and no path outside the root.
 * That is a policy applied by this layer, not an operating-system sandbox:
 * a command the operator allow-lists is an ordinary process running as the
 * host user, and whatever that program can be made to do, the model can do.
 *
 * Every implementation must hold these invariants, whatever the model sends:
 *
 * - Every path is relative to the workspace root and stays inside it after
 *   symbolic links are resolved. Version-control metadata is off limits.
 * - `applyEdit` and `runCommand` are refused unless `canWrite` is true.
 * - `applyEdit` never writes under a dependency store, never through a hard
 *   link, and replaces a file by rename instead of writing in place.
 * - `runCommand` runs only allow-listed commands, matched on their whole
 *   argument vector, from an argument array, never through a shell.
 * - Every output is capped; a cap is reported, never silently applied.
 *
 * Methods reject with a {@link ToolError} for anything the model can cause.
 */
export interface ToolHost {
  /** True only for a `workspace-write` run. */
  readonly canWrite: boolean;
  /** Human-readable allow-list entries, shown to the model so it does not guess. Empty: no command tool. */
  readonly commands: readonly string[];
  readFile(input: {
    readonly path: string;
    readonly startLine?: number;
    readonly maxLines?: number;
  }): Promise<ReadFileResult>;
  listDir(input: { readonly path: string }): Promise<{
    readonly entries: readonly DirEntry[];
    readonly truncated: boolean;
  }>;
  /** Literal text search. Never a regular expression: a model-written pattern must not be able to stall the host. */
  search(
    input: { readonly query: string; readonly path?: string; readonly caseSensitive?: boolean },
    signal: AbortSignal,
  ): Promise<{ readonly matches: readonly SearchMatch[]; readonly truncated: boolean }>;
  /**
   * Replaces exactly one occurrence of `oldText` with `newText`. An empty
   * `oldText` creates a new file and fails when the file already exists.
   */
  applyEdit(input: {
    readonly path: string;
    readonly oldText: string;
    readonly newText: string;
  }): Promise<{ readonly created: boolean }>;
  runCommand(
    input: { readonly command: string; readonly args: readonly string[] },
    signal: AbortSignal,
  ): Promise<CommandResult>;
}

/** Builds the tool host for one run, from the request's workspace and profile. */
export type ToolHostFactory = (run: {
  readonly cwd: string;
  readonly profile: "read-only" | "workspace-write";
}) => ToolHost;

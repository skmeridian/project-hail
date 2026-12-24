import fs from "node:fs/promises";
import path from "node:path";

import type { ProcessHost } from "../types.js";
import { isInside, isVcsSegment, resolveWorkspacePath, type WorkspacePath } from "./paths.js";
import {
  ToolError,
  type CommandResult,
  type DirEntry,
  type ReadFileResult,
  type SearchMatch,
  type ToolHost,
  type ToolHostFactory,
} from "./toolHost.js";

/** One allow-list entry: a command and the arguments its invocation must start with. */
export interface AllowedCommand {
  /** The exact command name the model must give, such as `git`. */
  readonly command: string;
  /** Leading arguments that must match exactly, such as `["commit"]`. Empty: any arguments. */
  readonly args?: readonly string[];
}

/** Caps of the workspace tool host. Every one has a default. */
export interface WorkspaceToolLimits {
  /** Largest file that is read, searched or written. */
  readonly maxFileBytes: number;
  /** Most characters one tool call returns. */
  readonly maxOutputChars: number;
  readonly maxDirEntries: number;
  readonly maxSearchMatches: number;
  /** Most files one search opens. */
  readonly maxSearchFiles: number;
  /** Longest matched line returned by a search. */
  readonly maxLineChars: number;
  readonly commandTimeoutMs: number;
}

/** The default caps. */
export const DEFAULT_TOOL_LIMITS: WorkspaceToolLimits = {
  maxFileBytes: 1_000_000,
  maxOutputChars: 40_000,
  maxDirEntries: 500,
  maxSearchMatches: 200,
  maxSearchFiles: 5000,
  maxLineChars: 300,
  commandTimeoutMs: 120_000,
};

/** Settings of the workspace tool host. */
export interface WorkspaceToolOptions {
  readonly limits?: Partial<WorkspaceToolLimits>;
  /** Directory names a search does not descend into. Version-control metadata is always skipped. */
  readonly ignoreDirs?: readonly string[];
  /** Commands a `workspace-write` run may start. Empty or absent: no command tool. */
  readonly commands?: readonly AllowedCommand[];
  /** Starts the commands. Absent: no command tool, whatever the allow-list says. */
  readonly processHost?: ProcessHost;
  /** The complete environment of a started command. Never a code-host credential. */
  readonly commandEnv?: Readonly<Record<string, string>>;
}

const DEFAULT_IGNORE_DIRS = ["node_modules"];
const BINARY_SNIFF_BYTES = 8000;

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String(error.code)
    : undefined;
}

function looksBinary(buffer: Buffer): boolean {
  return buffer.subarray(0, BINARY_SNIFF_BYTES).includes(0);
}

function splitLines(text: string): string[] {
  const lines = text.split(/\r\n|\n|\r/u);
  // A trailing line ending does not start another line.
  if (lines.length > 1 && lines.at(-1) === "") lines.pop();
  return lines;
}

/** Renders an allow-list entry for the tool description. */
function describe(entry: AllowedCommand): string {
  return [entry.command, ...(entry.args ?? [])].join(" ");
}

/**
 * The real {@link ToolHost}: tools executed on this host's file system,
 * confined to one workspace root.
 *
 * A path is checked twice. First lexically ({@link resolveWorkspacePath}),
 * then against the real file system: the deepest existing part of the path
 * is resolved through its symbolic links and must still lie inside the real
 * root and outside version-control metadata. A write additionally refuses a
 * target that is itself a symbolic link. A checked path could still be
 * swapped between check and use by another process in the workspace; the
 * only processes there are the allow-listed commands, which is why that list
 * must be short.
 */
export function createWorkspaceToolHost(
  run: { readonly cwd: string; readonly profile: "read-only" | "workspace-write" },
  options: WorkspaceToolOptions = {},
): ToolHost {
  const limits: WorkspaceToolLimits = { ...DEFAULT_TOOL_LIMITS, ...options.limits };
  const canWrite = run.profile === "workspace-write";
  const allowed = canWrite && options.processHost !== undefined ? (options.commands ?? []) : [];
  const ignored = new Set(
    [...DEFAULT_IGNORE_DIRS, ...(options.ignoreDirs ?? [])].map((name) => name.toLowerCase()),
  );
  let realRootPromise: Promise<string> | undefined;
  const realRoot = (): Promise<string> => (realRootPromise ??= fs.realpath(run.cwd));

  /** Resolves a checked path through symbolic links; returns the real path of its deepest existing part. */
  async function confine(target: WorkspacePath): Promise<void> {
    const root = await realRoot();
    let probe = target.absolute;
    for (;;) {
      let real: string;
      try {
        real = await fs.realpath(probe);
      } catch (error) {
        const code = errorCode(error);
        if ((code === "ENOENT" || code === "ENOTDIR") && probe !== run.cwd) {
          const parent = path.dirname(probe);
          if (parent === probe) break;
          probe = parent;
          continue;
        }
        throw new ToolError("failed", "the path could not be resolved");
      }
      if (!isInside(root, real)) {
        throw new ToolError("outside-workspace", "path leads outside the repository");
      }
      if (path.relative(root, real).split(path.sep).some(isVcsSegment)) {
        throw new ToolError("forbidden-path", "version-control metadata is not accessible");
      }
      return;
    }
    throw new ToolError("outside-workspace", "path leads outside the repository");
  }

  async function checked(requested: unknown): Promise<WorkspacePath> {
    const target = resolveWorkspacePath(run.cwd, requested);
    await confine(target);
    return target;
  }

  async function readText(target: WorkspacePath): Promise<string> {
    let stat;
    try {
      stat = await fs.stat(target.absolute);
    } catch {
      throw new ToolError("not-found", `no such file: ${target.relative}`);
    }
    if (!stat.isFile()) throw new ToolError("invalid-input", `${target.relative} is not a file`);
    if (stat.size > limits.maxFileBytes) {
      throw new ToolError(
        "too-large",
        `${target.relative} is larger than ${String(limits.maxFileBytes)} bytes; use search to find the part you need`,
      );
    }
    const buffer = await fs.readFile(target.absolute);
    if (looksBinary(buffer)) {
      throw new ToolError("invalid-input", `${target.relative} is a binary file`);
    }
    return buffer.toString("utf8");
  }

  function requireWrite(what: string): void {
    if (!canWrite)
      throw new ToolError("not-allowed", `${what} is not available in a read-only run`);
  }

  return {
    canWrite,
    commands: allowed.map(describe),

    async readFile(input): Promise<ReadFileResult> {
      const target = await checked(input.path);
      const lines = splitLines(await readText(target));
      const first = Math.max(1, Math.trunc(input.startLine ?? 1));
      const wanted = Math.max(1, Math.trunc(input.maxLines ?? lines.length));
      const picked: string[] = [];
      let chars = 0;
      let truncated = false;
      for (let index = first - 1; index < lines.length && picked.length < wanted; index += 1) {
        const line = lines[index] ?? "";
        if (chars + line.length + 1 > limits.maxOutputChars && picked.length > 0) {
          truncated = true;
          break;
        }
        picked.push(line.slice(0, limits.maxOutputChars));
        truncated ||= line.length > limits.maxOutputChars;
        chars += line.length + 1;
      }
      const lastLine = first + picked.length - 1;
      return {
        text: picked.join("\n"),
        firstLine: first,
        lastLine,
        totalLines: lines.length,
        truncated,
      };
    },

    async listDir(input) {
      const target = await checked(input.path);
      let dirents;
      try {
        dirents = await fs.readdir(target.absolute, { withFileTypes: true });
      } catch (error) {
        const missing = errorCode(error) === "ENOENT";
        throw new ToolError(
          missing ? "not-found" : "invalid-input",
          missing
            ? `no such directory: ${target.relative}`
            : `${target.relative} is not a directory`,
        );
      }
      const entries: DirEntry[] = dirents
        .filter((dirent) => !isVcsSegment(dirent.name))
        .map((dirent) => ({
          name: dirent.name,
          kind: dirent.isDirectory()
            ? ("dir" as const)
            : dirent.isFile()
              ? ("file" as const)
              : ("other" as const),
        }))
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      return {
        entries: entries.slice(0, limits.maxDirEntries),
        truncated: entries.length > limits.maxDirEntries,
      };
    },

    async search(input, signal) {
      if (typeof input.query !== "string" || input.query === "") {
        throw new ToolError("invalid-input", "query must be a non-empty string");
      }
      const start = await checked(input.path ?? ".");
      const fold = (value: string) => (input.caseSensitive === true ? value : value.toLowerCase());
      const needle = fold(input.query);
      const matches: SearchMatch[] = [];
      let files = 0;
      let truncated = false;

      const scanFile = async (absolute: string, relative: string): Promise<void> => {
        files += 1;
        let buffer: Buffer;
        try {
          const stat = await fs.stat(absolute);
          if (!stat.isFile() || stat.size > limits.maxFileBytes) return;
          buffer = await fs.readFile(absolute);
        } catch {
          return;
        }
        if (looksBinary(buffer)) return;
        splitLines(buffer.toString("utf8")).forEach((line, index) => {
          if (!fold(line).includes(needle)) return;
          if (matches.length >= limits.maxSearchMatches) {
            truncated = true;
            return;
          }
          matches.push({
            path: relative,
            line: index + 1,
            text: line.slice(0, limits.maxLineChars),
          });
        });
      };

      const walk = async (absolute: string, segments: readonly string[]): Promise<void> => {
        let dirents;
        try {
          dirents = await fs.readdir(absolute, { withFileTypes: true });
        } catch {
          return;
        }
        dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
        for (const dirent of dirents) {
          signal.throwIfAborted();
          if (truncated) return;
          if (files >= limits.maxSearchFiles) {
            truncated = true;
            return;
          }
          // Symbolic links are never followed: a link is the one way a walk could leave the root.
          if (dirent.isSymbolicLink() || isVcsSegment(dirent.name)) continue;
          const below = [...segments, dirent.name];
          const next = path.join(absolute, dirent.name);
          if (dirent.isDirectory()) {
            if (!ignored.has(dirent.name.toLowerCase())) await walk(next, below);
          } else if (dirent.isFile()) {
            await scanFile(next, below.join("/"));
          }
        }
      };

      let stat;
      try {
        stat = await fs.stat(start.absolute);
      } catch {
        throw new ToolError("not-found", `no such path: ${start.relative}`);
      }
      if (stat.isDirectory()) await walk(start.absolute, start.segments);
      else await scanFile(start.absolute, start.relative);
      return { matches, truncated };
    },

    async applyEdit(input) {
      requireWrite("editing files");
      if (typeof input.oldText !== "string" || typeof input.newText !== "string") {
        throw new ToolError("invalid-input", "old_text and new_text must be strings");
      }
      const target = await checked(input.path);
      if (target.segments.length === 0) {
        throw new ToolError("invalid-input", "path must name a file");
      }
      let existing;
      try {
        existing = await fs.lstat(target.absolute);
      } catch {
        existing = undefined;
      }
      if (existing?.isSymbolicLink() === true) {
        throw new ToolError("outside-workspace", "refusing to write through a symbolic link");
      }
      if (Buffer.byteLength(input.newText, "utf8") > limits.maxFileBytes) {
        throw new ToolError("too-large", "new_text is larger than the file size limit");
      }

      if (input.oldText === "") {
        if (existing !== undefined) {
          throw new ToolError(
            "invalid-input",
            `${target.relative} already exists; give the old_text to replace`,
          );
        }
        await fs.mkdir(path.dirname(target.absolute), { recursive: true });
        // The parent may have been a link created meanwhile; check the place we are about to write.
        await confine(target);
        await fs.writeFile(target.absolute, input.newText, { encoding: "utf8", flag: "wx" });
        return { created: true };
      }

      if (existing === undefined) {
        throw new ToolError("not-found", `no such file: ${target.relative}`);
      }
      const current = await readText(target);
      let oldText = input.oldText;
      let newText = input.newText;
      if (!current.includes(oldText) && current.includes("\r\n")) {
        // A model writes LF; a file checked out on Windows may hold CRLF. Match in the file's own endings.
        oldText = oldText.replace(/\r?\n/gu, "\r\n");
        newText = newText.replace(/\r?\n/gu, "\r\n");
      }
      const first = current.indexOf(oldText);
      if (first === -1) {
        throw new ToolError(
          "not-found",
          `old_text was not found in ${target.relative}; it must match the file exactly, including whitespace`,
        );
      }
      if (current.indexOf(oldText, first + 1) !== -1) {
        throw new ToolError(
          "invalid-input",
          `old_text occurs more than once in ${target.relative}; include more surrounding lines so it is unique`,
        );
      }
      const updated = current.slice(0, first) + newText + current.slice(first + oldText.length);
      if (Buffer.byteLength(updated, "utf8") > limits.maxFileBytes) {
        throw new ToolError("too-large", "the edited file would exceed the file size limit");
      }
      await fs.writeFile(target.absolute, updated, "utf8");
      return { created: false };
    },

    async runCommand(input, signal): Promise<CommandResult> {
      requireWrite("running commands");
      const processHost = options.processHost;
      const args = input.args;
      if (
        typeof input.command !== "string" ||
        !Array.isArray(args) ||
        args.some((arg) => typeof arg !== "string" || arg.includes("\0"))
      ) {
        throw new ToolError(
          "invalid-input",
          "command must be a string and args an array of strings",
        );
      }
      const entry = allowed.find(
        (candidate) =>
          candidate.command === input.command &&
          (candidate.args ?? []).every((arg, index) => args[index] === arg),
      );
      if (processHost === undefined || entry === undefined) {
        throw new ToolError(
          "not-allowed",
          allowed.length === 0
            ? "no commands are available in this run"
            : `that command is not allowed; allowed: ${allowed.map(describe).join("; ")}`,
        );
      }
      const child = processHost.spawn({
        command: entry.command,
        args: [...args],
        cwd: await realRoot(),
        env: options.commandEnv ?? {},
        limits: {
          wallClockMs: limits.commandTimeoutMs,
          maxStdoutBytes: limits.maxOutputChars * 4,
        },
        signal,
      });
      let output = "";
      let truncated = false;
      const collect = (line: string): void => {
        if (output.length + line.length + 1 > limits.maxOutputChars) {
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
        truncated: truncated || exit.stdoutTruncated,
        timedOut: exit.timedOut,
      };
    },
  };
}

/** A factory that builds a workspace tool host per run, all with the same settings. */
export function workspaceToolHostFactory(options: WorkspaceToolOptions = {}): ToolHostFactory {
  return (run) => createWorkspaceToolHost(run, options);
}

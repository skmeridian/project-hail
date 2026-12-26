import path from "node:path";

import {
  envValue,
  findOnPosixPath,
  findOnWindowsPath,
  isFullDirectory,
} from "../../util/programPath.js";
import type { CommandFs } from "../../util/programPath.js";

export { findOnPosixPath, findOnWindowsPath, isFullDirectory };
export type { CommandFs };

/** How a command will actually be started. */
export type CommandResolution =
  | {
      readonly ok: true;
      /** The native executable to start. */
      readonly file: string;
      readonly args: readonly string[];
      /** True when `args` are already quoted and must be passed to the operating system untouched. */
      readonly verbatim: boolean;
      /** Which route was taken; `direct` and `node-script` involve no shell at all. */
      readonly via: "direct" | "node-script" | "cmd" | "powershell";
    }
  | { readonly ok: false; readonly error: string };

/** What to resolve. `env` is the child's environment: its PATH decides, not the host's. */
export interface CommandInput {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly platform: NodeJS.Platform;
}

const win = path.win32;
const BATCH_EXTENSIONS = new Set([".cmd", ".bat"]);
const POWERSHELL_ARGS = [
  "-NoLogo",
  "-NoProfile",
  "-NonInteractive",
  "-ExecutionPolicy",
  "Bypass",
  "-File",
];

/** Characters `cmd.exe` gives a meaning to; each is neutralised with a caret. */
const CMD_META = /([()\][%!^"`<>&|;, *?])/gu;

/** A command that could not be found, worded like the operating system's own error. */
function notFound(command: string): CommandResolution {
  return { ok: false, error: `spawn ${command} ENOENT` };
}

/** A file under the child's `SystemRoot\\System32`, or null when it is not there. */
function inSystem32(
  env: Readonly<Record<string, string>>,
  fs: CommandFs,
  ...parts: string[]
): string | null {
  const root = envValue(env, "SystemRoot");
  if (root === undefined || !isFullDirectory(root, true)) return null;
  const file = win.join(root, "System32", ...parts);
  return fs.isFile(file) ? file : null;
}

/**
 * Reads the script a package-manager launcher shim starts with Node, as a
 * path relative to the shim. Returns null for anything that is not plainly
 * "run this one script with node and pass the arguments on", so an unusual
 * shim is never second-guessed and goes through `cmd.exe` instead.
 */
export function nodeScriptOfShim(content: string): string | null {
  if (/NODE_PATH/iu.test(content)) return null;
  if (!/\bnode(?:\.exe)?\b/iu.test(content)) return null;
  const targets = new Set<string>();
  for (const match of content.matchAll(/"%(?:~dp0|dp0%)\\([^"%\r\n]+\.[cm]?js)"\s+%\*/giu)) {
    if (match[1] !== undefined) targets.add(match[1]);
  }
  const [only] = [...targets];
  return targets.size === 1 && only !== undefined ? only : null;
}

/** Quotes one argument by the C runtime's rules, so the program receives it unchanged. */
export function quoteArgument(arg: string): string {
  // Backslashes count double before a quote and at the end, and as themselves elsewhere.
  const escaped = arg.replace(/\\+|"/gu, (run, at: number) => {
    if (run === '"') return '\\"';
    const next = arg.charAt(at + run.length);
    return next === "" || next === '"' ? run + run : run;
  });
  return `"${escaped}"`;
}

/**
 * Builds the single command line handed to `cmd.exe /d /s /c` for a batch
 * file. Every argument is quoted for the program and then every character
 * `cmd.exe` interprets is caret-escaped, twice, because a batch file parses
 * its arguments a second time when it forwards them. The result is that an
 * argument can contain spaces, quotes, `&`, `|`, `%` or `^` and still arrives
 * as one literal value and never as a command.
 */
export function batchCommandLine(file: string, args: readonly string[]): string {
  const escape = (text: string): string => text.replace(CMD_META, "^$1");
  const parts = [escape(file), ...args.map((arg) => escape(escape(quoteArgument(arg))))];
  return `"${parts.join(" ")}"`;
}

/**
 * Decides how to start a command without ever building a shell command line
 * from caller text on POSIX, and with the least shell possible on Windows.
 *
 * On Windows a tool is often a `.cmd` or `.ps1` shim rather than a native
 * executable, and the operating system cannot start those directly. A shim
 * that only launches a Node script is bypassed (Node is started on the script
 * itself); another batch file runs through `cmd.exe` with fully escaped
 * arguments; a PowerShell script runs through `-File`, which takes arguments
 * literally. Arguments that cannot be passed safely are refused.
 *
 * On every platform the result names an existing file by its full path. A
 * bare name that is not on an absolute PATH entry is an error: the operating
 * system is never left to search for it, because its search can include the
 * working directory.
 */
export function resolveCommand(input: CommandInput, fs: CommandFs): CommandResolution {
  const { command, args, cwd, env, platform } = input;
  if (platform !== "win32") {
    const file = command.includes("/")
      ? path.posix.resolve(cwd, command)
      : findOnPosixPath(command, env, fs);
    if (file === null || !fs.isFile(file)) return notFound(command);
    return { ok: true, file, args, verbatim: false, via: "direct" };
  }

  const found = findOnWindowsPath(command, cwd, env, fs);
  if (found === null) return notFound(command);

  const extension = win.extname(found).toLowerCase();
  if (extension === ".ps1") {
    const shell =
      findOnWindowsPath("pwsh.exe", cwd, env, fs) ??
      findOnWindowsPath("powershell.exe", cwd, env, fs) ??
      inSystem32(env, fs, "WindowsPowerShell", "v1.0", "powershell.exe");
    if (shell === null) return notFound("powershell.exe");
    return {
      ok: true,
      file: shell,
      args: [...POWERSHELL_ARGS, found, ...args],
      verbatim: false,
      via: "powershell",
    };
  }
  if (!BATCH_EXTENSIONS.has(extension)) {
    return { ok: true, file: found, args, verbatim: false, via: "direct" };
  }

  const shimContent = fs.readText(found);
  const relative = shimContent === null ? null : nodeScriptOfShim(shimContent);
  if (relative !== null) {
    const script = win.resolve(win.dirname(found), relative);
    const sibling = win.join(win.dirname(found), "node.exe");
    const node = fs.isFile(sibling) ? sibling : findOnWindowsPath("node.exe", cwd, env, fs);
    if (node !== null && fs.isFile(script)) {
      return { ok: true, file: node, args: [script, ...args], verbatim: false, via: "node-script" };
    }
  }

  const unsafe = [found, ...args].some((text) => /[\r\n\0]/u.test(text));
  if (unsafe) {
    return {
      ok: false,
      error: "an argument contains a line break, which cannot be passed to a batch file safely",
    };
  }
  const named = envValue(env, "ComSpec");
  const comSpec =
    named !== undefined && isFullDirectory(named, true) && fs.isFile(named)
      ? named
      : (inSystem32(env, fs, "cmd.exe") ?? findOnWindowsPath("cmd.exe", cwd, env, fs));
  if (comSpec === null) return notFound("cmd.exe");
  return {
    ok: true,
    file: comSpec,
    args: ["/d", "/s", "/c", batchCommandLine(found, args)],
    verbatim: true,
    via: "cmd",
  };
}

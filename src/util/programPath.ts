/**
 * Where a program is found. Hail starts programs with a checkout as their
 * working directory, and a pull request decides what is in a checkout. The one
 * rule here is that a program is named by a name on `PATH` or by its full path,
 * and that the working directory never takes part in finding it.
 */
import path from "node:path";

const win = path.win32;
const DEFAULT_PATHEXT = ".COM;.EXE;.BAT;.CMD";
/** What POSIX systems search when `PATH` is not set at all. */
const DEFAULT_POSIX_PATH = "/usr/local/bin:/usr/bin:/bin";
/** What Windows can start without another program. */
const NATIVE_EXTENSIONS = [".exe", ".com"];

/** The file-system reads command resolution needs. Injected so the Windows rules are testable anywhere. */
export interface CommandFs {
  /** True when the path is an existing regular file. */
  isFile(file: string): boolean;
  /** The file's text, or null when it cannot be read. */
  readText(file: string): string | null;
}

/** Reads an environment variable the way Windows does: names are case-insensitive. */
export function envValue(env: Readonly<Record<string, string>>, name: string): string | undefined {
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === wanted) return value;
  }
  return undefined;
}

/**
 * True for a path that means the same place whatever the working directory
 * and the current drive are. On Windows that needs a drive letter or a UNC
 * root: `\dir` counts as absolute for the path library but is still relative
 * to the current drive, which a child can choose.
 */
export function isFullDirectory(dir: string, windows: boolean): boolean {
  if (!windows) return path.posix.isAbsolute(dir);
  return /^[A-Za-z]:[\\/]/u.test(dir) || /^[\\/]{2}[^\\/]+[\\/]+[^\\/]+/u.test(dir);
}

/**
 * Whether a configured program is found the same way whatever the working
 * directory is: by a plain name, which is looked up on `PATH`, or by its full
 * path. Everything else depends on a directory or a drive (`tools/run`,
 * `.\\run`, and on Windows `\\run` and `C:run`).
 */
export function isHostProgram(command: string, platform: NodeJS.Platform): boolean {
  if (command === "" || command === "." || command === "..") return false;
  if (!/[\\/]/u.test(command) && !/^[A-Za-z]:/u.test(command)) return true;
  return isFullDirectory(command, platform === "win32");
}

/** `PATH` without the entries that would be read relative to the working directory. */
export function absolutePathEntries(searchPath: string, platform: NodeJS.Platform): string {
  const windows = platform === "win32";
  const separator = windows ? ";" : ":";
  return searchPath
    .split(separator)
    .filter((dir) => isFullDirectory(dir.trim().replace(/^"(.*)"$/u, "$1"), windows))
    .join(separator);
}

/**
 * Finds the file a bare command name refers to on a POSIX system, using the
 * child's PATH. Only absolute PATH entries are searched: an empty or relative
 * entry would mean "the working directory", which is the workspace.
 */
export function findOnPosixPath(
  command: string,
  env: Readonly<Record<string, string>>,
  fs: Pick<CommandFs, "isFile">,
): string | null {
  for (const directory of (env["PATH"] ?? "").split(":")) {
    if (!isFullDirectory(directory, false)) continue;
    const candidate = path.posix.join(directory, command);
    if (fs.isFile(candidate)) return candidate;
  }
  return null;
}

/** The endings a shell would try, in lower case, and `.ps1`, which Hail starts itself. */
function extensionsOf(env: Readonly<Record<string, string>>): string[] {
  const extensions = (envValue(env, "PATHEXT") ?? DEFAULT_PATHEXT)
    .split(";")
    .map((ext) => ext.trim().toLowerCase())
    .filter((ext) => ext.startsWith("."));
  return extensions.includes(".ps1") ? extensions : [...extensions, ".ps1"];
}

/**
 * Finds the file a command name refers to on Windows, using the child's PATH
 * and PATHEXT. The working directory is deliberately not searched for a bare
 * name, and PATH entries that are not absolute are skipped (they would be
 * read relative to the working directory), so a file planted in a workspace
 * can never shadow a real tool.
 */
export function findOnWindowsPath(
  command: string,
  cwd: string,
  env: Readonly<Record<string, string>>,
  fs: Pick<CommandFs, "isFile">,
  extensions: readonly string[] = extensionsOf(env),
): string | null {
  const hasDirectory = /[\\/]/u.test(command) || win.isAbsolute(command);
  const directories = hasDirectory
    ? [""]
    : (envValue(env, "PATH") ?? "")
        .split(";")
        .map((dir) => dir.trim().replace(/^"(.*)"$/u, "$1"))
        .filter((dir) => isFullDirectory(dir, true));

  for (const directory of directories) {
    const base = hasDirectory ? win.resolve(cwd, command) : win.join(directory, command);
    if (extensions.includes(win.extname(base).toLowerCase()) && fs.isFile(base)) return base;
    for (const ext of extensions) {
      if (fs.isFile(base + ext)) return base + ext;
    }
  }
  return null;
}

/**
 * The file to start for a native program (one that needs no shell or
 * interpreter), or null when there is none.
 *
 * Invariant: the operating system is given a full path, so it never searches
 * by itself. Its own search can begin in the working directory.
 */
export function nativeProgram(
  command: string,
  env: Readonly<Record<string, string>>,
  platform: NodeJS.Platform,
  fs: Pick<CommandFs, "isFile">,
): string | null {
  if (!isHostProgram(command, platform)) return null;
  if (isFullDirectory(command, platform === "win32")) return command;
  if (platform !== "win32") {
    return findOnPosixPath(command, { PATH: env["PATH"] ?? DEFAULT_POSIX_PATH }, fs);
  }
  // The directory is only read for a command that names one, and this one does not.
  return findOnWindowsPath(command, "", env, fs, NATIVE_EXTENSIONS);
}

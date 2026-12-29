import { mkdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

import type { GitRunner, GitRunOptions } from "./git.js";
import { splitOutput } from "./git.js";
import { readPlain } from "./plainFile.js";
import { assertFullSha } from "./refs.js";

/** A tree that cannot be laid out for a scanner without hiding something from it. */
export class ScanTreeError extends Error {
  constructor(problem: string) {
    super(`the tree cannot be prepared for a scan: ${problem}`);
    this.name = "ScanTreeError";
  }
}

/** One entry of a git tree. */
export interface TreeEntry {
  readonly mode: string;
  readonly sha: string;
  /** Repository path with forward slashes. Untrusted. */
  readonly path: string;
}

/**
 * Files that tell an audit tool or a package manager what to do: which
 * registry to ask, which advisories to ignore, which program to load. By
 * lower-case file name.
 */
const SCANNER_CONFIG = new Set([
  ".npmrc",
  ".pnpmfile.cjs",
  ".pnpmfile.mjs",
  "pnpm-workspace.yaml",
  ".yarnrc",
  ".yarnrc.yml",
  "osv-scanner.toml",
  "pip.conf",
  ".nsprc",
  ".auditrc",
]);
/** The same for tools that keep their configuration in a directory. */
const SCANNER_CONFIG_PATH = /(?:^|\/)\.cargo\/(?:config(?:\.toml)?|audit\.toml)$/u;
/** Files that make a scanner that walks the tree skip others. They hold no configuration worth keeping. */
const IGNORE_FILES = new Set([".gitignore", ".ignore", ".rgignore"]);

const nameOf = (file: string): string => file.slice(file.lastIndexOf("/") + 1).toLowerCase();

/** Whether a file steers a scanner, so that only the base branch's version of it counts. */
export function isScannerConfig(file: string): boolean {
  return SCANNER_CONFIG.has(nameOf(file)) || SCANNER_CONFIG_PATH.test(file.toLowerCase());
}

/** What a path means to the configured scanners. */
export interface ScanFileKinds {
  /** A scanner reads dependencies from it. */
  isDependencyFile(file: string): boolean;
  /** It configures a scanner, by the operator's word. */
  isConfigFile(file: string): boolean;
}

/** Whether an entry is a regular file: no link, no submodule. */
export const isFile = (entry: TreeEntry): boolean =>
  entry.mode === "100644" || entry.mode === "100755";

/**
 * Which files of `tree` a scanner is given. Pure.
 *
 * Invariants:
 * - Scanner configuration comes from `trusted` (the base branch) alone, so a
 *   pull request can neither add, change nor remove any.
 * - Only regular files are laid out: no link that leads out of the
 *   directory, no submodule.
 * - A dependency file that is not a regular file is an error: the scanner
 *   would not see it, and would report less than there is.
 *
 * @param kinds which paths a scanner reads dependencies from, and which
 *   configure it besides those of {@link isScannerConfig}
 * @throws {ScanTreeError}
 */
export function planScanTree(
  tree: readonly TreeEntry[],
  trusted: readonly TreeEntry[],
  kinds: ScanFileKinds,
): TreeEntry[] {
  const configures = (file: string): boolean => isScannerConfig(file) || kinds.isConfigFile(file);
  if (tree.some((entry) => !isFile(entry) && kinds.isDependencyFile(entry.path))) {
    throw new ScanTreeError("a dependency file is a link or a submodule");
  }
  const kept = tree.filter(
    (entry) => isFile(entry) && !configures(entry.path) && !IGNORE_FILES.has(nameOf(entry.path)),
  );
  return [...kept, ...trusted.filter((entry) => isFile(entry) && configures(entry.path))];
}

/** Settings inside `package.json` that choose the package manager to run or what its audit ignores. */
const MANIFEST_SETTINGS = ["packageManager", "devEngines", "pnpm"] as const;

function parseManifest(text: string): Record<string, unknown> {
  const value: unknown = JSON.parse(text.replace(/^\uFEFF/u, ""));
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new SyntaxError("not an object");
  }
  return value as Record<string, unknown>;
}

/**
 * A `package.json` whose tool settings are those of the base branch, or none
 * where the base has no such file. Pure.
 *
 * Invariant: `packageManager` names a program that is downloaded and run, so
 * it is never taken from a pull request.
 *
 * @throws {ScanTreeError} for a manifest that is not a JSON object
 */
export function withTrustedManifestSettings(text: string, trusted: string | null): string {
  try {
    const manifest = parseManifest(text);
    const base = trusted === null ? {} : parseManifest(trusted);
    for (const key of MANIFEST_SETTINGS) {
      Reflect.deleteProperty(manifest, key);
      if (Object.hasOwn(base, key)) manifest[key] = base[key];
    }
    return `${JSON.stringify(manifest, null, 2)}\n`;
  } catch (error) {
    if (error instanceof SyntaxError) throw new ScanTreeError("a package.json cannot be parsed");
    throw error;
  }
}

/**
 * Every entry of a commit's tree, whatever its kind.
 *
 * Invariant: all of them or an error, never a part.
 */
export async function listTree(
  git: GitRunner,
  local: Pick<GitRunOptions, "cwd" | "gitDir" | "signal">,
  sha: string,
): Promise<TreeEntry[]> {
  const { stdout } = await git.run(["ls-tree", "-r", "-z", "--full-tree", sha], local);
  return splitOutput(stdout, "nul").map((line) => {
    const [, mode = "", sha1 = "", file = ""] = /^(\d+) \S+ (\S+)\t(.*)$/su.exec(line) ?? [];
    if (file === "") throw new ScanTreeError("git listed an entry that cannot be read");
    return { mode, sha: sha1, path: file };
  });
}

/** Where git runs for {@link writeScanTree}, and where the tree goes. */
export interface ScanTreeOptions {
  readonly git: GitRunner;
  /** The host's git directory; the caller has checked its seal. */
  readonly gitDir: string;
  /** A directory only the host writes to, for the index of the new tree. */
  readonly hostTempDir: string;
  /** The directory to fill. It must not exist, and must lie in a registered workspace. */
  readonly directory: string;
  readonly kinds: ScanFileKinds;
  readonly signal?: AbortSignal;
}

/**
 * Writes the files of `commit` into a directory of their own for a scanner,
 * with every scanner setting taken from `trusted` (see {@link planScanTree}
 * and {@link withTrustedManifestSettings}). No repository is made there, and
 * the checkout an agent may have written to is not read.
 */
export async function writeScanTree(
  options: ScanTreeOptions,
  commit: string,
  trusted: string,
): Promise<void> {
  assertFullSha(commit, "the commit to scan");
  assertFullSha(trusted, "the trusted commit");
  const { git, directory, signal } = options;
  await mkdir(directory);
  const local: GitRunOptions = {
    cwd: directory,
    gitDir: options.gitDir,
    env: { GIT_INDEX_FILE: path.join(options.hostTempDir, `${path.basename(directory)}.index`) },
    ...(signal === undefined ? {} : { signal }),
  };
  const base = await listTree(git, local, trusted);
  const entries = planScanTree(await listTree(git, local, commit), base, options.kinds);
  await git.run(["read-tree", "--empty"], local);
  await git.run(["update-index", "-z", "--index-info"], {
    ...local,
    stdin: entries.map(({ mode, sha, path: file }) => `${mode} ${sha}\t${file}\0`).join(""),
  });
  await git.run(["checkout-index", "--all", "--quiet"], {
    ...local,
    workTree: directory,
  });

  const baseManifests = new Map(base.filter(isFile).map((entry) => [entry.path, entry.sha]));
  for (const entry of entries) {
    if (nameOf(entry.path) !== "package.json") continue;
    const sha = baseManifests.get(entry.path);
    // Unchanged from the base: nothing in it needs replacing.
    if (sha === entry.sha) continue;
    const known = sha === undefined ? null : await git.run(["cat-file", "blob", sha], local);
    const parts = entry.path.split("/");
    const file = path.join(directory, ...parts);
    const rel = path.relative(directory, file);
    // A commit can materialize a symlink or a second name. Neither is read.
    if (rel.startsWith("..") || path.isAbsolute(rel)) continue;
    const text = await readPlain(1024 * 1024, directory, ...parts);
    if (text === null) {
      await unlink(file).catch(() => undefined);
      continue;
    }
    await writeFile(file, withTrustedManifestSettings(text, known?.stdout ?? null), "utf8");
  }
}

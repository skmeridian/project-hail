import { createHash } from "node:crypto";
import { copyFile, lstat, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import type { ClassifiedError } from "../core/types.js";
import { formatConfig, objectFormatOf } from "./objectFormat.js";
import type { ObjectFormat } from "./objectFormat.js";
import { isFullSha } from "./refs.js";

/**
 * The split between the host's repository and the agent's.
 *
 * A workspace has two directories under two different roots, and a git
 * directory in each. The agent's directory is under the work root; the
 * host's is under the host root, which is outside the work root and is
 * never handed to an agent.
 *
 * - `<hostDir>/git` belongs to the host. Host git always names it
 *   explicitly and never discovers a repository from a working directory.
 *   Its configuration is written by the host only.
 * - `<agentDir>/repo/.git` belongs to the agent. It is a throwaway
 *   repository written here file by file, sharing the host's objects
 *   read-only through an alternates file, so the agent can inspect history
 *   and commit. The host never runs git inside it. What the agent commits is
 *   read back as plain data: a ref file, then objects that are re-packed and
 *   verified before the host uses them.
 *
 * So anything an agent writes into its repository's configuration, hooks or
 * attributes has no effect on host git.
 */

/** The host git directory was changed by something other than host git. Not retried: a human must look. */
export class WorkspaceTamperedError extends Error implements ClassifiedError {
  readonly retryClass = "fatal" as const;
  constructor() {
    super("the host git directory of this workspace was modified; refusing to run host git in it");
    this.name = "WorkspaceTamperedError";
  }
}

const SEALED_FILES = [
  "config",
  "config.worktree",
  "commondir",
  "gitdir",
  path.join("info", "attributes"),
  path.join("info", "exclude"),
  path.join("objects", "info", "alternates"),
  path.join("objects", "info", "http-alternates"),
  // Ways to make git see a different history than the objects say.
  path.join("info", "grafts"),
  "shallow",
];

/**
 * Directories the host never fills. Old-style remote and branch
 * shorthands, linked worktrees and submodule repositories each give git
 * another place to read a URL, a configuration or a repository from.
 */
const SEALED_DIRS = ["remotes", "branches", "worktrees", "modules"];

/**
 * A digest of everything in a git directory that can make git run a
 * program, talk to another server or read another repository:
 * configuration (including per-worktree configuration), attributes,
 * alternates and hooks. Taken when the host prepares the directory and
 * compared before every host git operation.
 */
export async function sealGitDir(gitDir: string): Promise<string> {
  const hash = createHash("sha256");
  // The directory itself must be a real directory, not a link or a pointer file.
  const self = await lstat(gitDir).catch(() => null);
  hash.update(`self\0${self?.isDirectory() === true ? "directory" : "other"}\0`);
  const add = async (label: string, file: string): Promise<void> => {
    const info = await lstat(file).catch(() => null);
    // A link here is itself a change worth noticing, wherever it points.
    const kind = info === null ? "absent" : info.isFile() ? "file" : "other";
    hash.update(`${label}\0${kind}\0`);
    if (kind === "file") hash.update(await readFile(file));
  };
  for (const name of SEALED_FILES) await add(name, path.join(gitDir, name));
  // What `hooks` is matters as well as what is in it: a link or a file there is a change.
  hash.update(`hooks\0${await entryKind(path.join(gitDir, "hooks"))}\0`);
  for (const name of SEALED_DIRS) {
    const dir = path.join(gitDir, name);
    hash.update(`dir:${name}\0${await entryKind(dir)}\0`);
    const inside = (await readdir(dir, { recursive: true }).catch(() => [])).sort();
    for (const entry of inside) {
      await add(`${name}/${entry.split(path.sep).join("/")}`, path.join(dir, entry));
    }
  }
  const hooks = (await readdir(path.join(gitDir, "hooks")).catch(() => []))
    .filter((name) => !name.endsWith(".sample"))
    .sort();
  for (const name of hooks) await add(`hook:${name}`, path.join(gitDir, "hooks", name));
  // Replacement refs swap one object for another. The host never creates
  // any, so the seal records that there are none, loose or packed.
  const replace = await readdir(path.join(gitDir, "refs", "replace"), { recursive: true }).catch(
    () => [],
  );
  const packed = await readFile(path.join(gitDir, "packed-refs"), "utf8").catch(() => "");
  const packedReplace = packed.split(/\r?\n/u).filter((line) => line.includes(" refs/replace/"));
  hash.update(
    `replace\0${JSON.stringify([...replace].sort())}\0${JSON.stringify(packedReplace)}\0`,
  );
  return hash.digest("hex");
}

async function entryKind(target: string): Promise<"absent" | "directory" | "other"> {
  const info = await lstat(target).catch(() => null);
  return info === null ? "absent" : info.isDirectory() ? "directory" : "other";
}

/**
 * Puts a host git directory into a known state before the host uses it:
 * the configuration is rewritten from scratch, and hooks, attributes,
 * per-worktree configuration, alternates, pointer files, remote and branch
 * shorthands, linked worktrees and submodule repositories are removed.
 * Used when a directory is created and again whenever a kept one is reused,
 * so nothing written there between jobs survives into the next seal.
 *
 * @param format the object format the directory was made with; git cannot read it under another
 */
export async function resetGitDirConfig(gitDir: string, format: ObjectFormat): Promise<void> {
  for (const name of SEALED_FILES.slice(1)) await rm(path.join(gitDir, name), { force: true });
  for (const name of ["hooks", ...SEALED_DIRS]) {
    await rm(path.join(gitDir, name), { recursive: true, force: true });
  }
  await rm(path.join(gitDir, "config"), { force: true });
  await writeFile(path.join(gitDir, "config"), agentConfig(process.platform, format), "utf8");
}

/** Throws {@link WorkspaceTamperedError} unless the git directory still matches its seal. */
export async function assertSealed(gitDir: string, seal: string): Promise<void> {
  if ((await sealGitDir(gitDir)) !== seal) throw new WorkspaceTamperedError();
}

/**
 * Writes the agent's throwaway repository into `<repoDir>/.git`,
 * positioned on `branch` at `headSha`, without running git: a `HEAD`, the
 * branch ref, a minimal configuration, an alternates file naming the host's
 * object store, and a copy of the host's index so the working tree shows as
 * clean. Called only right after the host checked the working tree out.
 */
export async function writeAgentRepo(
  repoDir: string,
  hostGit: string,
  branch: string,
  headSha: string,
): Promise<void> {
  const agentGit = path.join(repoDir, ".git");
  const ref = path.join(agentGit, "refs", "heads", ...branch.split("/"));
  await mkdir(path.join(agentGit, "objects", "info"), { recursive: true });
  await mkdir(path.join(agentGit, "refs", "tags"), { recursive: true });
  await mkdir(path.dirname(ref), { recursive: true });
  await writeFile(path.join(agentGit, "HEAD"), `ref: refs/heads/${branch}\n`, "utf8");
  await writeFile(ref, `${headSha}\n`, "utf8");
  const config = agentConfig(process.platform, objectFormatOf(headSha));
  await writeFile(path.join(agentGit, "config"), config, "utf8");
  // Git reads this path with forward slashes on every platform.
  const objects = path.join(hostGit, "objects").split(path.sep).join("/");
  await writeFile(path.join(agentGit, "objects", "info", "alternates"), `${objects}\n`, "utf8");
  await copyFile(path.join(hostGit, "index"), path.join(agentGit, "index")).catch(() => undefined);
}

/**
 * The configuration the host writes for a repository with a working tree
 * (its own git directory and the agent's throwaway one). It carries the file-system facts
 * `git init` would have probed, so a clean working tree shows as clean on
 * case-insensitive file systems and where there is no executable bit. It also
 * names the object format, without which git reads a repository as SHA-1.
 */
export function agentConfig(platform: NodeJS.Platform, format: ObjectFormat): string {
  const { version, lines: extensions } = formatConfig(format);
  const lines = [
    "[core]",
    `\trepositoryformatversion = ${String(version)}`,
    "\tbare = false",
    "\tlogallrefupdates = true",
  ];
  if (platform === "win32") lines.push("\tfilemode = false", "\tsymlinks = false");
  if (platform === "win32" || platform === "darwin") lines.push("\tignorecase = true");
  if (platform === "darwin") lines.push("\tprecomposeunicode = true");
  lines.push(...extensions);
  return `${lines.join("\n")}\n`;
}

/** Where the agent's repository says it is. Both parts are untrusted until validated here. */
export interface AgentHead {
  /** The checked-out branch, or null for a detached or unreadable `HEAD`. */
  readonly branch: string | null;
  /** The commit, or null when it could not be read as a full commit id. */
  readonly sha: string | null;
}

/** Reads a small regular file as text; null for anything else (missing, a link, a directory, too large). */
async function readSmallFile(file: string): Promise<string | null> {
  const info = await lstat(file).catch(() => null);
  if (info === null || !info.isFile() || info.size > 1024 * 1024) return null;
  return readFile(file, "utf8").catch(() => null);
}

/**
 * Reads the agent repository's head as data, by parsing its files. Git is
 * not run there. Anything unexpected (a link, a malformed ref, an
 * abbreviated id) yields null rather than a guess.
 */
export async function readAgentHead(repoDir: string): Promise<AgentHead> {
  const agentGit = path.join(repoDir, ".git");
  const head = (await readSmallFile(path.join(agentGit, "HEAD")))?.trim() ?? "";
  const symbolic = /^ref: refs\/heads\/(\S+)$/u.exec(head);
  if (symbolic === null) return { branch: null, sha: isFullSha(head) ? head : null };
  const branch = symbolic[1] ?? "";
  if (branch.split("/").some((part) => part === "" || part === "." || part === "..")) {
    return { branch: null, sha: null };
  }
  const loose = (
    await readSmallFile(path.join(agentGit, "refs", "heads", ...branch.split("/")))
  )?.trim();
  if (loose !== undefined) return { branch, sha: isFullSha(loose) ? loose : null };
  const packed = (await readSmallFile(path.join(agentGit, "packed-refs"))) ?? "";
  for (const line of packed.split(/\r?\n/u)) {
    const [sha = "", name = ""] = line.split(" ");
    if (name === `refs/heads/${branch}`) return { branch, sha: isFullSha(sha) ? sha : null };
  }
  return { branch, sha: null };
}

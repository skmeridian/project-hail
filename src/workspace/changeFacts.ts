import { randomBytes } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";

import type { GitRunner, GitRunOptions } from "./git.js";
import { splitOutput } from "./git.js";
import { assertFullSha } from "./refs.js";
import { removeTree } from "./remove.js";
import type { Workspace } from "./types.js";

/** One changed file. A renamed file is one entry, under its new path. */
export interface ChangedFileFacts {
  /** Repository path after the change; untrusted text. */
  readonly path: string;
  /** Set for a renamed file: its path at the merge base. */
  readonly oldPath?: string;
  /** Null for a file git takes for binary. */
  readonly addedLines: number | null;
  readonly deletedLines: number | null;
  /** The length of the file at the merge base and at the head. Null: not there, or binary. */
  readonly linesBefore: number | null;
  readonly linesAfter: number | null;
}

/** A lockfile name and the manifest names that belong beside it. */
export interface LockfileNames {
  readonly lockfile: string;
  readonly manifests: readonly string[];
}

/** What the host's git says about a change. */
export interface ChangeFacts {
  readonly files: readonly ChangedFileFacts[];
  /** Changed paths the base branch's own `.gitattributes` marks `linguist-generated`. */
  readonly baseGeneratedPaths: readonly string[];
  /** Manifests beside a changed lockfile, in the head tree and in the base branch's tree. */
  readonly manifestPaths: readonly string[];
  readonly baseManifestPaths: readonly string[];
}

/** What to compare. */
export interface ChangeFactsRequest {
  /** The tip of the base branch, already in the workspace's git directory. */
  readonly baseSha: string;
  readonly lockfiles: readonly LockfileNames[];
  /**
   * The two commits (or trees, for `from`) to compare. Omitted: the merge base and the workspace's
   * head, which is the whole pull request.
   */
  readonly between?: { readonly from: string; readonly to: string };
  readonly signal?: AbortSignal;
}

/** Longest list of paths put on one command line; Windows allows about 32000 characters in all. */
const MAX_ARG_CHARS = 16_000;

/** Splits paths into groups that each fit on a command line. */
export function pathGroups(paths: readonly string[], maxChars = MAX_ARG_CHARS): string[][] {
  const groups: string[][] = [];
  let used = Infinity;
  for (const item of paths) {
    const cost = item.length + 3;
    if (used + cost > maxChars) {
      groups.push([]);
      used = 0;
    }
    groups.at(-1)?.push(item);
    used += cost;
  }
  return groups;
}

interface NumstatEntry {
  readonly oldPath: string;
  readonly path: string;
  readonly added: number | null;
  readonly deleted: number | null;
}

/** Parses `git diff --numstat -z`, renames included. Throws on output it does not know. */
export function parseNumstat(output: string): NumstatEntry[] {
  const parts = splitOutput(output, "nul");
  const entries: NumstatEntry[] = [];
  const next = (index: number): string => {
    const part = parts[index];
    if (part === undefined) throw new Error("git printed an incomplete change list");
    return part;
  };
  for (let i = 0; i < parts.length; i += 1) {
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/u.exec(next(i));
    if (match === null) throw new Error("git printed a change list that could not be read");
    const count = (text: string | undefined): number | null => (text === "-" ? null : Number(text));
    const added = count(match[1]);
    const deleted = count(match[2]);
    const single = match[3] ?? "";
    if (single !== "") {
      entries.push({ oldPath: single, path: single, added, deleted });
      continue;
    }
    // A rename: the counts, then the old path, then the new one.
    entries.push({ oldPath: next(i + 1), path: next(i + 2), added, deleted });
    i += 2;
  }
  return entries;
}

const DIFF = ["diff", "--numstat", "-z", "--no-ext-diff", "--no-textconv", "--no-color"];

/**
 * Reads the size facts of a change from the host's git directory: every file
 * that differs between the merge base and the workspace's head, or between
 * the two commits of `request.between`.
 *
 * Invariants:
 * - Attributes come from the base branch only. Git runs with an index made
 *   from the base tree and an empty working tree, so a `.gitattributes` in
 *   the pull request can neither mark a file generated nor mark it binary to
 *   hide its lines.
 * - The working tree is not read; every figure comes from commits.
 * - Paths are passed literally, never as patterns.
 * - Any git failure throws. A partial answer is never returned.
 * - The scratch directory is inside the workspace, which the ledger already
 *   lists, and is removed on success and on failure.
 *
 * Call it on a workspace no agent has run in, or directly after
 * `HostGit.head`, which checks the seal of the git directory and takes the
 * agent's commits in as untrusted objects. Nothing of the agent's repository
 * or working tree is read here.
 */
export async function readChangeFacts(
  git: GitRunner,
  workspace: Pick<Workspace, "gitDir" | "hostDir" | "headSha">,
  request: ChangeFactsRequest,
): Promise<ChangeFacts> {
  const { hostDir, gitDir } = workspace;
  const { baseSha, between, signal } = request;
  assertFullSha(baseSha, "the base commit");
  const headSha = between?.to ?? workspace.headSha;
  assertFullSha(headSha, "the head commit");
  if (between !== undefined) assertFullSha(between.from, "the first commit");
  const scratch = path.join(hostDir, "tmp", `measure-${randomBytes(6).toString("hex")}`);
  const workTree = path.join(scratch, "empty");
  const options: GitRunOptions = {
    cwd: hostDir,
    gitDir,
    workTree,
    env: { GIT_INDEX_FILE: path.join(scratch, "index"), GIT_LITERAL_PATHSPECS: "1" },
    ...(signal === undefined ? {} : { signal }),
  };
  try {
    await mkdir(workTree, { recursive: true });
    await git.run(["read-tree", baseSha], options);
    const start = between?.from ?? (await git.text(["merge-base", baseSha, headSha], options));
    const range = await git.run([...DIFF, "--find-renames", start, headSha, "--"], options);
    const changed = parseNumstat(range.stdout);
    const paths = changed.map((entry) => entry.path);

    const empty = await git.text(["hash-object", "-t", "tree", "--stdin"], {
      ...options,
      stdin: "",
    });
    const lengths = async (commit: string, at: readonly string[]) => {
      const found = new Map<string, number | null>();
      for (const group of pathGroups(at)) {
        const args = [...DIFF, "--no-renames", empty, commit, "--", ...group];
        for (const entry of parseNumstat((await git.run(args, options)).stdout)) {
          found.set(entry.path, entry.added);
        }
      }
      return found;
    };
    const before = await lengths(
      start,
      changed.map((entry) => entry.oldPath),
    );
    const after = await lengths(headSha, paths);

    const manifests = manifestCandidates(paths, request.lockfiles);
    return {
      files: changed.map((entry) => ({
        path: entry.path,
        ...(entry.oldPath === entry.path ? {} : { oldPath: entry.oldPath }),
        addedLines: entry.added,
        deletedLines: entry.deleted,
        linesBefore: before.get(entry.oldPath) ?? null,
        linesAfter: after.get(entry.path) ?? null,
      })),
      baseGeneratedPaths: await generatedPaths(git, options, paths),
      manifestPaths: await filesIn(git, options, headSha, manifests),
      baseManifestPaths: await filesIn(git, options, baseSha, manifests),
    };
  } finally {
    await removeTree(hostDir, scratch);
  }
}

/** Where the manifest of each changed lockfile would be. */
function manifestCandidates(
  paths: readonly string[],
  lockfiles: readonly LockfileNames[],
): string[] {
  const manifestsOf = new Map(lockfiles.map((rule) => [rule.lockfile, rule.manifests]));
  const wanted = paths.flatMap((file) => {
    const slash = file.lastIndexOf("/") + 1;
    return (manifestsOf.get(file.slice(slash)) ?? []).map((name) => file.slice(0, slash) + name);
  });
  return [...new Set(wanted)];
}

/** Those of `paths` that are ordinary files in the commit's tree. */
async function filesIn(
  git: GitRunner,
  options: GitRunOptions,
  commit: string,
  paths: readonly string[],
): Promise<string[]> {
  const found: string[] = [];
  for (const group of pathGroups(paths)) {
    const args = ["ls-tree", "-z", "--full-tree", commit, "--", ...group];
    for (const entry of splitOutput((await git.run(args, options)).stdout, "nul")) {
      const tab = entry.indexOf("\t");
      if (entry.startsWith("100")) found.push(entry.slice(tab + 1));
    }
  }
  return found;
}

/** Those of `paths` the index's `.gitattributes` mark generated; the index holds the base tree. */
async function generatedPaths(
  git: GitRunner,
  options: GitRunOptions,
  paths: readonly string[],
): Promise<string[]> {
  if (paths.length === 0) return [];
  const answer = await git.run(["check-attr", "--cached", "-z", "--stdin", "linguist-generated"], {
    ...options,
    stdin: `${paths.join("\0")}\0`,
  });
  const fields = splitOutput(answer.stdout, "nul");
  return paths.filter((file, index) => {
    if (fields[index * 3] !== file) throw new Error("git answered about another path");
    const value = fields[index * 3 + 2];
    return value === "set" || value === "true";
  });
}

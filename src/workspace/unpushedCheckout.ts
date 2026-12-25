/** Turns a checkout of the remote head into one of a commit that was never pushed. Host git only. */
import { rm } from "node:fs/promises";
import path from "node:path";

import type { ChangedFile } from "../forge/types.js";
import { assertSealed, writeAgentRepo } from "./agentRepo.js";
import type { GitRunner } from "./git.js";
import { splitOutput } from "./git.js";
import { assertFullSha } from "./refs.js";
import type { Workspace } from "./types.js";

/**
 * Puts the branch and the working tree at `headSha`, a commit the host's git
 * directory already holds, and gives the agent a new throwaway repository.
 *
 * @returns the workspace as it is now; the one passed in no longer holds.
 */
export async function placeCommit(
  git: GitRunner,
  workspace: Workspace,
  headSha: string,
  signal?: AbortSignal,
): Promise<Workspace> {
  assertFullSha(headSha, "the commit to check out");
  await assertSealed(workspace.gitDir, workspace.gitDirSeal);
  await git.run(["reset", "--hard", "--quiet", headSha], {
    ...{ cwd: workspace.hostDir, gitDir: workspace.gitDir, workTree: workspace.path },
    ...(signal === undefined ? {} : { signal }),
  });
  await rm(path.join(workspace.path, ".git"), { recursive: true, force: true });
  await writeAgentRepo(workspace.path, workspace.gitDir, workspace.branch, headSha);
  return { ...workspace, headSha };
}

const STATUS: Readonly<Record<string, ChangedFile["status"]>> = {
  A: "added",
  M: "modified",
  D: "removed",
  R: "renamed",
  C: "copied",
};

/** Reads `git diff --name-status -z`. A rename or copy names two paths. Pure. */
export function parseNameStatus(text: string): ChangedFile[] {
  const parts = splitOutput(text, "nul");
  const files: ChangedFile[] = [];
  for (let at = 0; at < parts.length;) {
    const status = STATUS[(parts[at] ?? "").slice(0, 1)] ?? "other";
    const twoPaths = status === "renamed" || status === "copied";
    const first = parts[at + 1];
    const last = twoPaths ? parts[at + 2] : first;
    if (first === undefined || last === undefined) throw new Error("git named a change no path");
    files.push({ path: last, status, ...(twoPaths ? { previousPath: first } : {}) });
    at += twoPaths ? 3 : 2;
  }
  return files;
}

/**
 * The change of the workspace's head against `baseTip`, as a code host shows
 * a pull request: from their merge base, so the base's own commits are not
 * part of it.
 */
export async function changeAgainst(
  git: GitRunner,
  workspace: Workspace,
  baseTip: string,
  signal?: AbortSignal,
): Promise<{ readonly files: readonly ChangedFile[]; readonly diff: string }> {
  assertFullSha(baseTip, "the base tip");
  await assertSealed(workspace.gitDir, workspace.gitDirSeal);
  const local = {
    ...{ cwd: workspace.hostDir, gitDir: workspace.gitDir, workTree: workspace.path },
    ...(signal === undefined ? {} : { signal }),
  };
  const { headSha } = workspace;
  const from = await git.text(["merge-base", baseTip, headSha], local);
  const how = ["--find-renames", "--no-ext-diff", "--no-textconv", "--no-color", "--no-relative"];
  const range = [from, headSha, "--"];
  const named = await git.run(["diff", "--name-status", "-z", ...how, ...range], local);
  const shape = ["--submodule=short", "--src-prefix=a/", "--dst-prefix=b/"];
  const diff = await git.run(["diff", ...how, ...shape, ...range], local);
  return { files: parseNameStatus(named.stdout), diff: diff.stdout };
}

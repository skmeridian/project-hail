/**
 * What a commit that was never pushed changes, as a patch a person can read
 * and apply. Host git only, and only commits: no file of a working tree is read.
 */
import { randomBytes } from "node:crypto";
import { mkdir, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";

import { assertSealed } from "./agentRepo.js";
import { parseNumstat } from "./changeFacts.js";
import type { GitRunner } from "./git.js";
import { assertFullSha } from "./refs.js";
import type { Workspace } from "./types.js";

/** One file of a change. The counts are null for a file git takes for binary. */
export interface ChangedFile {
  /** Untrusted text. A renamed file is two entries: one that goes and one that comes. */
  readonly path: string;
  readonly added: number | null;
  readonly deleted: number | null;
}

/** The difference between two commits. */
export interface CommitChange {
  readonly files: readonly ChangedFile[];
  /** Null when it is larger than the limit; it is never cut. */
  readonly patch: Uint8Array | null;
}

const EXACT = ["--no-renames", "--no-ext-diff", "--no-textconv", "--no-color"];

/**
 * The change from `from` to `to`. The patch is binary-safe and names full
 * object ids, so `git apply` takes it on a checkout of `from`.
 */
export async function commitChange(
  git: GitRunner,
  workspace: Workspace,
  range: { readonly from: string; readonly to: string },
  limits: { readonly maxBytes: number; readonly signal?: AbortSignal },
): Promise<CommitChange> {
  const { from, to } = range;
  assertFullSha(from, "the start of the change");
  assertFullSha(to, "the end of the change");
  await assertSealed(workspace.gitDir, workspace.gitDirSeal);
  const local = {
    cwd: workspace.hostDir,
    gitDir: workspace.gitDir,
    ...(limits.signal === undefined ? {} : { signal: limits.signal }),
  };
  const counted = await git.run(["diff", "--numstat", "-z", ...EXACT, from, to, "--"], local);
  const files = parseNumstat(counted.stdout).map(({ path: name, added, deleted }) => ({
    ...{ path: name, added, deleted },
  }));
  // Into a file: a large change must not fill the memory before its size is known.
  const dir = path.join(workspace.hostDir, "tmp");
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, `change-${randomBytes(6).toString("hex")}.patch`);
  try {
    const whole = ["diff", "--binary", "--full-index", ...EXACT, `--output=${file}`];
    await git.run([...whole, from, to, "--"], local);
    const tooLarge = (await stat(file)).size > limits.maxBytes;
    return { files, patch: tooLarge ? null : new Uint8Array(await readFile(file)) };
  } finally {
    await rm(file, { force: true });
  }
}

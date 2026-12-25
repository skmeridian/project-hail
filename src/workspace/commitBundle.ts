/**
 * Moves a commit that was never pushed out of one checkout and into another,
 * as a git bundle. Host git only: both ends are the host's git directory.
 */
import { randomBytes } from "node:crypto";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

import { assertSealed } from "./agentRepo.js";
import type { GitRunner } from "./git.js";
import { GitError, splitOutput } from "./git.js";
import { assertFullSha } from "./refs.js";
import type { Workspace } from "./types.js";

/** The one ref a bundle names. It exists in a git directory only while a bundle is made. */
const BUNDLE_REF = "refs/hail/shadow";

/** A commit and the objects that `remoteSha` does not reach. */
export interface BundledCommit {
  readonly headSha: string;
  /** The first parent of `headSha`. */
  readonly parentSha: string;
  readonly remoteSha: string;
  readonly bundle: Uint8Array;
}

/** A stored commit that is not what its record says, or cannot be read. It must not be used. */
export class BundleDamagedError extends Error {
  constructor(options?: ErrorOptions) {
    super("the stored commit is damaged and was not used", options);
    this.name = "BundleDamagedError";
  }
}

const hostGit = (workspace: Workspace, signal?: AbortSignal) => ({
  cwd: workspace.hostDir,
  gitDir: workspace.gitDir,
  ...(signal === undefined ? {} : { signal }),
});

/** Runs `use` with a file name in the host's own scratch space, and removes the file afterwards. */
async function withFile<T>(workspace: Workspace, use: (file: string) => Promise<T>): Promise<T> {
  const dir = path.join(workspace.hostDir, "tmp");
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, `commit-${randomBytes(6).toString("hex")}.bundle`);
  try {
    return await use(file);
  } finally {
    await rm(file, { force: true });
  }
}

/**
 * Bundles `headSha` without what `remoteSha` reaches.
 *
 * @returns the bundle, or `too-large` when it would exceed `maxBytes`.
 */
export async function bundleCommit(
  git: GitRunner,
  workspace: Workspace,
  commit: { readonly headSha: string; readonly remoteSha: string },
  limits: { readonly maxBytes: number; readonly signal?: AbortSignal },
): Promise<BundledCommit | "too-large"> {
  const { headSha, remoteSha } = commit;
  assertFullSha(headSha, "the commit to keep");
  assertFullSha(remoteSha, "the remote head");
  await assertSealed(workspace.gitDir, workspace.gitDirSeal);
  const local = hostGit(workspace, limits.signal);
  const parentSha = await git.text(["rev-parse", "--verify", `${headSha}^1`], local);
  return withFile(workspace, async (file) => {
    try {
      await git.run(["update-ref", BUNDLE_REF, headSha], local);
      await git.run(["bundle", "create", "--quiet", file, BUNDLE_REF, `^${remoteSha}`], local);
    } finally {
      // Not under the caller's signal: an aborted job must not leave the ref behind.
      await git.run(["update-ref", "-d", BUNDLE_REF], hostGit(workspace));
    }
    if ((await stat(file)).size > limits.maxBytes) return "too-large";
    return { headSha, parentSha, remoteSha, bundle: new Uint8Array(await readFile(file)) };
  });
}

/**
 * Adds a bundled commit to the host's git directory of a checkout that
 * was made at `remoteSha`. No ref and no file of the working tree changes.
 *
 * Invariant: returns only when the bundle named exactly `headSha`, every
 * object id was recomputed, nothing the commit needs is missing, its first
 * parent is `parentSha` and it descends from `remoteSha`.
 *
 * @throws {BundleDamagedError} otherwise. A timeout or an abort keeps its own error.
 */
export async function unbundleCommit(
  git: GitRunner,
  workspace: Workspace,
  commit: BundledCommit,
  signal?: AbortSignal,
): Promise<void> {
  const { headSha, parentSha, remoteSha } = commit;
  for (const sha of [headSha, parentSha, remoteSha]) assertFullSha(sha, "a stored commit");
  // The record's remote head must be the head this checkout was made at.
  if (remoteSha !== workspace.headSha) throw new BundleDamagedError();
  await assertSealed(workspace.gitDir, workspace.gitDirSeal);
  const local = hostGit(workspace, signal);
  const checks = { ...local, env: { GIT_CONFIG_COUNT: "1", ...FSCK } };
  await withFile(workspace, async (file) => {
    await writeFile(file, commit.bundle);
    try {
      const heads = splitOutput(await git.text(["bundle", "list-heads", file], local), "line");
      if (heads.length !== 1 || heads[0] !== `${headSha} ${BUNDLE_REF}`) {
        throw new BundleDamagedError();
      }
      await git.run(["bundle", "unbundle", file], checks);
      await git.run(["rev-list", "--objects", "--quiet", headSha, `^${remoteSha}`], local);
      const parent = await git.text(["rev-parse", "--verify", `${headSha}^1`], local);
      const descends = ["merge-base", "--is-ancestor", remoteSha, headSha];
      if (parent !== parentSha || !(await git.test(descends, local))) {
        throw new BundleDamagedError();
      }
    } catch (error) {
      if (!(error instanceof GitError) || error.retryClass === "transient") throw error;
      throw new BundleDamagedError({ cause: error });
    }
  });
}

/** Makes git check every object it takes from a bundle, as it does for a fetch from a stranger. */
const FSCK = { GIT_CONFIG_KEY_0: "transfer.fsckObjects", GIT_CONFIG_VALUE_0: "true" };

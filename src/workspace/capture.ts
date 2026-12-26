import { randomBytes } from "node:crypto";
import { copyFile, rm } from "node:fs/promises";
import path from "node:path";

import type { Clock } from "../core/types.js";
import { assertSealed, readAgentHead } from "./agentRepo.js";
import type { GitRunner } from "./git.js";
import { matchesIndex, stageTree } from "./stage.js";
import type {
  ApplyOutcome,
  ArtifactWriter,
  CaptureOutcome,
  PreservedWork,
  Workspace,
} from "./types.js";

/** What capture needs. */
export interface CaptureOptions {
  readonly git: GitRunner;
  readonly clock: Clock;
  readonly artifacts: ArtifactWriter;
  /** A patch larger than this is not stored. */
  readonly maxPatchBytes: number;
}

/**
 * Saves an interrupted run's work so that paid-for work is not lost: every
 * change since the workspace was checked out (committed but unpushed,
 * uncommitted, untracked and not ignored) becomes one patch against the
 * commit the run started on.
 *
 * The capture does not disturb the workspace. It reads the working tree
 * through the host's git directory and stages into a scratch index in the
 * host's own scratch directory, so the working tree and the agent's own
 * repository stay exactly as the agent left them. The agent's repository is
 * not opened with git.
 */
export async function captureWork(
  options: CaptureOptions,
  workspace: Workspace,
  reason: string,
  signal?: AbortSignal,
): Promise<CaptureOutcome> {
  const { git } = options;
  const index = path.join(
    workspace.hostDir,
    "tmp",
    `capture-${randomBytes(6).toString("hex")}.index`,
  );
  await assertSealed(workspace.gitDir, workspace.gitDirSeal);
  const local = {
    cwd: workspace.hostDir,
    gitDir: workspace.gitDir,
    env: { GIT_INDEX_FILE: index },
    ...(signal === undefined ? {} : { signal }),
  };
  try {
    // Starting from the real index means only changed files are hashed again.
    const copied = await copyFile(path.join(workspace.gitDir, "index"), index).then(
      () => true,
      () => false,
    );
    if (!copied) await git.run(["read-tree", workspace.headSha], local);
    const { after: tree } = await stageTree(git, {
      ...local,
      workTree: workspace.path,
    });
    const patch = (
      await git.run(
        [
          "diff",
          "--binary",
          "--full-index",
          "--no-renames",
          "--no-ext-diff",
          "--no-textconv",
          "--no-color",
          workspace.headSha,
          tree,
        ],
        local,
      )
    ).stdoutBytes;
    if (patch.length === 0) return { kind: "nothing-to-save" };
    if (patch.length > options.maxPatchBytes) return { kind: "too-large", bytes: patch.length };
    const saved = await options.artifacts.savePreservedWork({
      threadKey: workspace.threadKey,
      baseSha: workspace.headSha,
      localHead: (await readAgentHead(workspace.path)).sha ?? workspace.headSha,
      patch,
      reason,
      createdAt: options.clock.now(),
    });
    return { kind: "saved", id: saved.id, bytes: patch.length };
  } finally {
    await rm(index, { force: true }).catch(() => undefined);
    await rm(`${index}.lock`, { force: true }).catch(() => undefined);
  }
}

/**
 * Applies preserved work to a workspace, as uncommitted changes. The patch
 * is applied only to the exact commit it was made against and only when it
 * applies completely; otherwise the workspace is left untouched and the
 * caller starts the run without it.
 */
export async function applyPreservedWork(
  git: GitRunner,
  workspace: Workspace,
  work: Pick<PreservedWork, "baseSha" | "patch">,
  signal?: AbortSignal,
): Promise<ApplyOutcome> {
  await assertSealed(workspace.gitDir, workspace.gitDirSeal);
  const local = {
    cwd: workspace.hostDir,
    gitDir: workspace.gitDir,
    ...(signal === undefined ? {} : { signal }),
  };
  // The working tree is the current directory because `git apply` edits
  // files relative to it; the repository is still named explicitly.
  const inTree = { ...local, cwd: workspace.path, workTree: workspace.path };
  const head = await git.text(["rev-parse", "--verify", "HEAD^{commit}"], local);
  const agentHead = (await readAgentHead(workspace.path)).sha;
  if (head !== work.baseSha || agentHead !== work.baseSha) return { kind: "base-mismatch" };
  const clean =
    (await git.test(["diff-index", "--cached", "--quiet", head, "--"], local)) &&
    (await matchesIndex(git, inTree));
  if (!clean) return { kind: "base-mismatch" };
  const apply = ["apply", "--whitespace=nowarn", "--binary"];
  // Any refusal, including a damaged patch, means "do not apply"; nothing was changed yet.
  const check = await git.run([...apply, "--check", "-"], {
    ...inTree,
    stdin: work.patch,
    okExitCodes: [0, 1, 128],
  });
  if (check.exitCode !== 0) return { kind: "does-not-apply" };
  await git.run([...apply, "-"], { ...inTree, stdin: work.patch });
  return { kind: "applied" };
}

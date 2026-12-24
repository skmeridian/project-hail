import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import path from "node:path";

/** The directories under the work root. Everything Hail writes to disk lives in one of them. */
export interface WorkRootLayout {
  /** The work root itself, resolved to its real path. */
  readonly root: string;
  /** One directory per job: the ephemeral workspaces. */
  readonly jobs: string;
  /** One directory per thread, used only when per-thread reuse is configured. */
  readonly threads: string;
  /** One bare mirror per repository: the shared object cache. */
  readonly cache: string;
  /** Shared, bounded stores for package managers, so ephemeral workspaces need not download again. */
  readonly deps: string;
}

/**
 * Resolves the work root to its real path and names its subdirectories.
 * The real path matters on Windows, where a temporary directory is often
 * spelled with a short (8.3) name that git and Node report differently;
 * comparing unresolved paths would make the containment check wrong.
 */
export async function resolveWorkRoot(workRoot: string): Promise<WorkRootLayout> {
  const root = await realpath(path.resolve(workRoot));
  return {
    root,
    jobs: path.join(root, "jobs"),
    threads: path.join(root, "threads"),
    cache: path.join(root, "cache"),
    deps: path.join(root, "deps"),
  };
}

/**
 * A directory name derived from untrusted text (a thread key, a repository
 * slug, a job id). The result holds only `[a-z0-9_-]`, starts with the given
 * prefix, is short enough for Windows path limits, never equals a reserved
 * device name, and ends in a hash of the exact input so two inputs that
 * differ only by case or punctuation never share a directory.
 */
export function safeDirName(prefix: string, text: string): string {
  const readable = text
    .toLowerCase()
    .replace(/[^a-z0-9-]+/gu, "_")
    .replace(/^[_-]+|[_-]+$/gu, "")
    .slice(0, 32)
    .replace(/[_-]+$/u, "");
  const hash = createHash("sha256").update(text, "utf8").digest("hex").slice(0, 12);
  return readable.length === 0 ? `${prefix}-${hash}` : `${prefix}-${readable}-${hash}`;
}

/**
 * True when `candidate` is strictly inside `root` (not the root itself),
 * judged on resolved paths. This is the guard that keeps removal and
 * creation inside the work root whatever a name contains.
 */
export function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return (
    relative.length > 0 &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

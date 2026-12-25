import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import path from "node:path";

/**
 * The directories Hail writes to. There are two roots, and neither is inside
 * the other.
 *
 * The **work root** holds what agents use: working trees, their home and
 * temporary directories. A runner hands directories under it to an agent.
 *
 * The **host root** holds what only the host uses: the git directory of
 * every workspace and the shared object cache. No path under it is ever
 * handed to an agent as writable, so a runner that confines writes to the
 * directories it was given, or an agent account without write permission
 * on the host root, cannot change the repository the host fetches, merges
 * and pushes from.
 */
export interface WorkRootLayout {
  /** The work root itself, resolved to its real path. */
  readonly root: string;
  /** The host root, resolved to its real path. Outside `root`. */
  readonly hostRoot: string;
  /** Under the host root: the host's half of each job's workspace. */
  readonly hostJobs: string;
  /** Under the host root: the host's half of each kept checkout. */
  readonly hostThreads: string;
  /** Under the host root: what the host keeps for one agent run, such as its git safety files. */
  readonly hostRuns: string;
  /** Under the host root: the log of every agent run, kept after the run (`cleanup.transcripts`). */
  readonly transcripts: string;
  /** One directory per job: the ephemeral workspaces. */
  readonly jobs: string;
  /** One directory per thread, used only when per-thread reuse is configured. */
  readonly threads: string;
  /** Under the host root: one bare mirror per repository, the shared object cache. */
  readonly cache: string;
  /** Shared, bounded stores for package managers, so ephemeral workspaces need not download again. */
  readonly deps: string;
}

/**
 * Resolves the work root to its real path and names its subdirectories.
 * The real path matters on Windows, where a temporary directory is often
 * spelled with a short (8.3) name that git and Node report differently;
 * comparing unresolved paths would make the containment check wrong.
 *
 * Both directories must exist. Throws when they are the same directory or
 * one contains the other: the separation is what keeps the host's git
 * directories out of an agent's reach, so it is never silently given up.
 */
export async function resolveWorkRoot(workRoot: string, hostRoot: string): Promise<WorkRootLayout> {
  const root = await realpath(path.resolve(workRoot));
  const host = await realpath(path.resolve(hostRoot));
  if (samePath(root, host) || isInside(root, host) || isInside(host, root)) {
    throw new TypeError(
      "the host root must be outside the work root, and the work root outside it",
    );
  }
  return {
    root,
    hostRoot: host,
    hostJobs: path.join(host, "jobs"),
    hostThreads: path.join(host, "threads"),
    hostRuns: path.join(host, "runs"),
    transcripts: path.join(host, "transcripts"),
    jobs: path.join(root, "jobs"),
    threads: path.join(root, "threads"),
    cache: path.join(host, "cache"),
    deps: path.join(root, "deps"),
  };
}

function samePath(a: string, b: string): boolean {
  const relative = path.relative(a, b);
  // A case-insensitive file system may spell one directory two ways.
  return relative.length === 0 || a.toLowerCase() === b.toLowerCase();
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

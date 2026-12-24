/**
 * Recursive removal that is safe to point at a directory the bot manages.
 *
 * Three properties matter more than speed here:
 *
 * 1. **Confinement.** Nothing outside the configured root is ever deleted.
 *    The target must sit strictly inside the root, both as written and after
 *    resolving links in its parent chain, and links met during the walk are
 *    unlinked, never followed.
 * 2. **Persistence.** Windows (and network or antivirus-scanned file systems
 *    anywhere) report `EPERM`, `EBUSY` or `ENOTEMPTY` for files that are only
 *    briefly held. Each operation is retried with backoff, and read-only
 *    entries are made writable before the retry.
 * 3. **Honesty.** The result says exactly what was removed, how many bytes,
 *    and what could not be removed. A partial removal is reported, not hidden.
 *
 * Long paths on Windows need no special handling by callers: every path used
 * here is absolute, and Node converts absolute paths to the extended-length
 * form for the operating system.
 */
import * as nodeFs from "node:fs/promises";
import path from "node:path";

/** The slice of `node:fs/promises` that removal needs; injectable for tests. */
export interface RemoveFs {
  lstat(target: string): Promise<{
    isDirectory(): boolean;
    isSymbolicLink(): boolean;
    size: number;
    mode: number;
  }>;
  readdir(target: string): Promise<string[]>;
  unlink(target: string): Promise<void>;
  rmdir(target: string): Promise<void>;
  chmod(target: string, mode: number): Promise<void>;
  realpath(target: string): Promise<string>;
}

/** Options for {@link removeTree}. */
export interface RemoveTreeOptions {
  /**
   * The directory removal is confined to. The target must be strictly inside
   * it; the root itself is never removed.
   */
  readonly root: string;
  /** Retries per file-system operation after the first attempt. Default 6. */
  readonly retries?: number;
  /** First backoff delay; doubles per retry up to {@link maxDelayMs}. Default 40 ms. */
  readonly baseDelayMs?: number;
  /** Upper bound for one backoff delay. Default 2000 ms. */
  readonly maxDelayMs?: number;
  /**
   * Total time one call may spend waiting between retries. Once it is spent,
   * every further operation gets a single attempt, so a tree full of locked
   * files fails in bounded time instead of waiting per file. Default 30 s.
   */
  readonly retryBudgetMs?: number;
  /** File-system implementation. Default `node:fs/promises`. */
  readonly fs?: RemoveFs;
  /** Sleep implementation. Default a real timer. */
  readonly sleep?: (ms: number) => Promise<void>;
}

/** One entry that could not be removed. */
export interface RemoveFailure {
  readonly path: string;
  /** The error code (`EBUSY`, `EPERM`, ...) or `UNKNOWN`. */
  readonly code: string;
  readonly message: string;
}

/** What {@link removeTree} did. `removed` is true only if nothing is left. */
export interface RemoveTreeResult {
  /** False when the target did not exist when removal started. */
  readonly existed: boolean;
  /** True when the target no longer exists (including when it never did). */
  readonly removed: boolean;
  /** Bytes of regular files that were deleted. */
  readonly bytes: number;
  readonly files: number;
  readonly dirs: number;
  /** Links that were unlinked (their targets were not touched). */
  readonly links: number;
  /** The first {@link MAX_REPORTED_FAILURES} failures. */
  readonly failures: readonly RemoveFailure[];
  /** Total number of failures, including those not listed. */
  readonly failureCount: number;
}

/** Failures listed in a result; the count is always exact. */
export const MAX_REPORTED_FAILURES = 20;

/**
 * Thrown when a removal is refused because it could touch something outside
 * the root. This is a programming or configuration error, never retried.
 */
export class UnsafePathError extends Error {
  override readonly name = "UnsafePathError";
  constructor(
    message: string,
    /** The offending path. */
    readonly target: string,
  ) {
    super(message);
  }
}

const RETRYABLE = new Set(["EBUSY", "EPERM", "EACCES", "ENOTEMPTY", "EMFILE", "ENFILE", "EAGAIN"]);
const PERMISSION = new Set(["EPERM", "EACCES"]);

/** Reads the `code` of a Node system error without trusting its shape. */
export function errorCode(error: unknown): string {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = error.code;
    if (typeof code === "string") return code;
  }
  return "UNKNOWN";
}

function comparable(target: string): string {
  const resolved = path.resolve(target);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * True when `target` is strictly inside `root` (not the root itself), judged
 * on the paths as written: no file-system access, `..` segments are resolved,
 * and comparison ignores case on Windows. Links are NOT resolved; use
 * {@link removeTree} for anything that deletes.
 */
export function isInside(root: string, target: string): boolean {
  const relative = path.relative(comparable(root), comparable(target));
  return relative !== "" && !path.isAbsolute(relative) && relative.split(path.sep)[0] !== "..";
}

/** True when `target` is the root itself or strictly inside it. */
export function isInsideOrEqual(root: string, target: string): boolean {
  return comparable(root) === comparable(target) || isInside(root, target);
}

/**
 * A root is acceptable for bulk deletion only if a mistake cannot take the
 * machine with it: it must be absolute and at least two levels below the
 * file-system root (so `/`, `C:\` and `/home` are refused).
 */
export function isAcceptableRoot(root: string): boolean {
  if (!path.isAbsolute(root)) return false;
  const resolved = path.resolve(root);
  const rest = resolved.slice(path.parse(resolved).root.length);
  return rest.split(path.sep).filter((segment) => segment !== "").length >= 2;
}

function assertConfined(root: string, target: string): void {
  if (!path.isAbsolute(root) || !path.isAbsolute(target)) {
    throw new UnsafePathError("removal needs absolute paths for both root and target", target);
  }
  if (!isAcceptableRoot(root)) {
    throw new UnsafePathError(`refusing to remove under the shallow root ${root}`, target);
  }
  if (!isInside(root, target)) {
    throw new UnsafePathError(`refusing to remove ${target}: not strictly inside ${root}`, target);
  }
}

interface Walk {
  readonly fs: RemoveFs;
  readonly sleep: (ms: number) => Promise<void>;
  readonly retries: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  retryBudgetMs: number;
  bytes: number;
  files: number;
  dirs: number;
  links: number;
  failureCount: number;
  readonly failures: RemoveFailure[];
}

function recordFailure(walk: Walk, target: string, error: unknown): void {
  walk.failureCount += 1;
  if (walk.failures.length < MAX_REPORTED_FAILURES) {
    const message = error instanceof Error ? error.message : String(error);
    walk.failures.push({ path: target, code: errorCode(error), message });
  }
}

/**
 * Runs one delete operation with retry. `ENOENT` counts as success: the entry
 * is gone, which is the goal. Returns the error when retries are exhausted.
 */
async function attempt(
  walk: Walk,
  target: string,
  operation: () => Promise<void>,
  onRetry?: (code: string) => Promise<void>,
): Promise<unknown> {
  for (let tries = 0; ; tries += 1) {
    try {
      await operation();
      return undefined;
    } catch (error) {
      const code = errorCode(error);
      if (code === "ENOENT") return undefined;
      if (!RETRYABLE.has(code) || tries >= walk.retries || walk.retryBudgetMs <= 0) return error;
      if (PERMISSION.has(code)) await makeWritable(walk, target);
      if (onRetry !== undefined) await onRetry(code);
      const delay = Math.min(walk.baseDelayMs * 2 ** tries, walk.maxDelayMs);
      walk.retryBudgetMs -= Math.max(delay, 1);
      await walk.sleep(delay);
    }
  }
}

/**
 * Best effort: a read-only entry, or a read-only parent, blocks deletion.
 * Only owner bits are added, so nothing becomes more visible to other users.
 */
async function makeWritable(walk: Walk, target: string): Promise<void> {
  for (const candidate of [target, path.dirname(target)]) {
    try {
      const stat = await walk.fs.lstat(candidate);
      if (stat.isSymbolicLink()) continue; // chmod would act on the link's target
      const ownerBits = stat.isDirectory() ? 0o700 : 0o600;
      await walk.fs.chmod(candidate, (stat.mode & 0o7777) | ownerBits);
    } catch {
      // Ignored: the retry reports the real failure if this did not help.
    }
  }
}

async function removeLink(walk: Walk, target: string): Promise<void> {
  const error = await attempt(walk, target, async () => {
    try {
      await walk.fs.unlink(target);
    } catch (unlinkError) {
      // A directory link or junction on Windows may need rmdir; rmdir on a
      // link removes the link only and fails on a real non-empty directory.
      const code = errorCode(unlinkError);
      if (code !== "EPERM" && code !== "EISDIR") throw unlinkError;
      await walk.fs.rmdir(target);
    }
  });
  if (error === undefined) walk.links += 1;
  else recordFailure(walk, target, error);
}

async function removeEntry(walk: Walk, target: string): Promise<void> {
  let stat;
  try {
    stat = await walk.fs.lstat(target);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") recordFailure(walk, target, error);
    return;
  }
  if (stat.isSymbolicLink()) return removeLink(walk, target);
  if (!stat.isDirectory()) {
    const error = await attempt(walk, target, () => walk.fs.unlink(target));
    if (error === undefined) {
      walk.files += 1;
      walk.bytes += stat.size;
    } else {
      recordFailure(walk, target, error);
    }
    return;
  }

  const failuresBefore = walk.failureCount;
  await removeChildren(walk, target);
  if (walk.failureCount > failuresBefore) return; // rmdir cannot succeed; do not add noise
  const error = await attempt(
    walk,
    target,
    () => walk.fs.rmdir(target),
    // Something was written while we were deleting: clear it and try again.
    async (code) => {
      if (code === "ENOTEMPTY") await removeChildren(walk, target);
    },
  );
  if (error === undefined) walk.dirs += 1;
  else recordFailure(walk, target, error);
}

async function removeChildren(walk: Walk, directory: string): Promise<void> {
  let names: string[] = [];
  const error = await attempt(walk, directory, async () => {
    names = await walk.fs.readdir(directory);
  });
  if (error !== undefined) {
    recordFailure(walk, directory, error);
    return;
  }
  for (const name of names) {
    await removeEntry(walk, path.join(directory, name));
  }
}

const realSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/**
 * Removes `target` and everything under it, confined to `options.root`.
 *
 * Invariants:
 * - Throws {@link UnsafePathError}, deleting nothing, when the target is not
 *   strictly inside the root, when the root is too shallow to be a managed
 *   directory, or when a link in the target's parent chain leads outside the
 *   root.
 * - Never follows a symbolic link or junction: a link is unlinked and its
 *   destination is left untouched, whether the link is the target itself or
 *   is met inside the tree.
 * - A missing target is success (`existed: false, removed: true`), so calling
 *   this twice is harmless.
 * - Never throws for an entry it could not delete; those are listed in the
 *   result and `removed` is false.
 */
export async function removeTree(
  target: string,
  options: RemoveTreeOptions,
): Promise<RemoveTreeResult> {
  assertConfined(options.root, target);
  const fs = options.fs ?? nodeFs;
  const walk: Walk = {
    fs,
    sleep: options.sleep ?? realSleep,
    retries: options.retries ?? 6,
    baseDelayMs: options.baseDelayMs ?? 40,
    maxDelayMs: options.maxDelayMs ?? 2000,
    retryBudgetMs: options.retryBudgetMs ?? 30_000,
    bytes: 0,
    files: 0,
    dirs: 0,
    links: 0,
    failureCount: 0,
    failures: [],
  };
  const gone = (existed: boolean): RemoveTreeResult => ({
    existed,
    removed: walk.failureCount === 0,
    bytes: walk.bytes,
    files: walk.files,
    dirs: walk.dirs,
    links: walk.links,
    failures: walk.failures,
    failureCount: walk.failureCount,
  });

  // Resolve links in the PARENT chain only. The target's own last segment is
  // deliberately not resolved: if it is a link, the link is what gets removed.
  let realRoot: string;
  let realParent: string;
  try {
    realRoot = await fs.realpath(path.resolve(options.root));
    realParent = await fs.realpath(path.dirname(path.resolve(target)));
  } catch (error) {
    if (errorCode(error) === "ENOENT") return gone(false);
    throw error;
  }
  if (!isInsideOrEqual(realRoot, realParent)) {
    throw new UnsafePathError(
      `refusing to remove ${target}: its parent resolves outside ${options.root}`,
      target,
    );
  }
  const realTarget = path.join(realParent, path.basename(path.resolve(target)));

  try {
    await fs.lstat(realTarget);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return gone(false);
    throw error;
  }
  await removeEntry(walk, realTarget);
  return gone(true);
}

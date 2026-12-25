/**
 * Recursive removal that is safe to point at a directory the bot manages.
 *
 * Three properties matter more than speed here:
 *
 * 1. **Confinement.** Nothing outside the configured root is ever deleted.
 *    The target must sit strictly inside the root, both as written and after
 *    resolving links in its parent chain, and links met during the walk are
 *    unlinked, never followed. Every directory is re-verified after it is
 *    listed, so a directory swapped for a link while the walk is running
 *    stops the walk instead of steering it (see `fsConfine.ts`).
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

import type { ConfineFs, Level } from "./fsConfine.js";
import {
  assertConfined,
  comparable,
  enterDirectory,
  errorCode,
  identityOf,
  isInsideOrEqual,
  openDirPinned,
  SwappedError,
  UnsafePathError,
  verifyDirectory,
} from "./fsConfine.js";

export {
  errorCode,
  isAcceptableRoot,
  isInside,
  isInsideOrEqual,
  UnsafePathError,
} from "./fsConfine.js";

/**
 * The slice of `node:fs/promises` that removal needs; injectable for tests.
 * Without `openDir` the walk still re-verifies every directory by path.
 */
export interface RemoveFs extends ConfineFs {
  readdir(target: string): Promise<string[]>;
  unlink(target: string): Promise<void>;
  rmdir(target: string): Promise<void>;
  chmod(target: string, mode: number): Promise<void>;
}

/** The real file system, with directories opened link-safely where the platform can. */
export const NODE_REMOVE_FS: RemoveFs = {
  lstat: (target) => nodeFs.lstat(target),
  realpath: (target) => nodeFs.realpath(target),
  readdir: (target) => nodeFs.readdir(target),
  unlink: (target) => nodeFs.unlink(target),
  rmdir: (target) => nodeFs.rmdir(target),
  chmod: (target, mode) => nodeFs.chmod(target, mode),
  openDir: openDirPinned,
};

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
  /** File-system implementation. Default {@link NODE_REMOVE_FS}. */
  readonly fs?: RemoveFs;
  /** Sleep implementation. Default a real timer. */
  readonly sleep?: (ms: number) => Promise<void>;
}

/** One entry that could not be removed. */
export interface RemoveFailure {
  readonly path: string;
  /**
   * The error code (`EBUSY`, `EPERM`, ...) or `UNKNOWN`. `ESWAPPED` means a
   * directory was replaced during the walk, which then stopped.
   */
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

const RETRYABLE = new Set(["EBUSY", "EPERM", "EACCES", "ENOTEMPTY", "EMFILE", "ENFILE", "EAGAIN"]);
const PERMISSION = new Set(["EPERM", "EACCES"]);

interface Walk {
  readonly fs: RemoveFs;
  /** The root with links resolved; every directory walked must stay inside it. */
  readonly realRoot: string;
  /** Set when a swap was detected: nothing more is touched. */
  aborted: boolean;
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

/** One entry of a directory being walked. */
interface Spot {
  /** Its real path, for reports. */
  readonly logical: string;
  /** The path it is operated on through. */
  readonly via: string;
  /** A path naming the directory that contains it. */
  readonly parent: string;
}

function spotOf(parent: Level, name: string): Spot {
  return {
    logical: path.join(parent.logical, name),
    via: path.join(parent.base, name),
    // An anchor is a link to the directory; the trailing `.` names the directory itself.
    parent: parent.anchored ? `${parent.base}${path.sep}.` : parent.base,
  };
}

/** Records why the walk can no longer be trusted, and stops it. */
function abort(walk: Walk, target: string, error: unknown): void {
  walk.aborted = true;
  recordFailure(walk, target, error);
}

/**
 * Re-verifies a directory by path. False when the walk must not act on it:
 * it is gone, or it was swapped (which also stops the whole walk).
 */
async function confirm(walk: Walk, level: Level): Promise<boolean> {
  try {
    return await verifyDirectory(walk.fs, walk.realRoot, level);
  } catch (error) {
    abort(walk, level.logical, error);
    return false;
  }
}

/**
 * The check before each entry. An anchored level cannot be redirected by a
 * path swap, so it needs none; any other level is verified again, because
 * its entries are addressed by a path that may have changed since the last
 * entry.
 */
async function stillSafe(walk: Walk, level: Level): Promise<boolean> {
  if (walk.aborted) return false;
  return level.anchored || confirm(walk, level);
}

/**
 * Runs one delete operation with retry. `ENOENT` counts as success: the entry
 * is gone, which is the goal. Returns the error when retries are exhausted.
 */
async function attempt(
  walk: Walk,
  spot: Spot,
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
      if (PERMISSION.has(code)) await makeWritable(walk, spot);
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
async function makeWritable(walk: Walk, spot: Spot): Promise<void> {
  for (const candidate of [spot.via, spot.parent]) {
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

async function removeLink(walk: Walk, spot: Spot): Promise<void> {
  const error = await attempt(walk, spot, async () => {
    try {
      await walk.fs.unlink(spot.via);
    } catch (unlinkError) {
      // A directory link or junction on Windows may need rmdir; rmdir on a
      // link removes the link only and fails on a real non-empty directory.
      const code = errorCode(unlinkError);
      if (code !== "EPERM" && code !== "EISDIR") throw unlinkError;
      await walk.fs.rmdir(spot.via);
    }
  });
  if (error === undefined) walk.links += 1;
  else recordFailure(walk, spot.logical, error);
}

async function removeEntry(walk: Walk, parent: Level, name: string): Promise<void> {
  if (!(await stillSafe(walk, parent))) return;
  const spot = spotOf(parent, name);
  let stat;
  try {
    stat = await walk.fs.lstat(spot.via);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") recordFailure(walk, spot.logical, error);
    return;
  }
  if (stat.isSymbolicLink()) return removeLink(walk, spot);
  if (!stat.isDirectory()) {
    const error = await attempt(walk, spot, () => walk.fs.unlink(spot.via));
    if (error === undefined) {
      walk.files += 1;
      walk.bytes += stat.size;
    } else {
      recordFailure(walk, spot.logical, error);
    }
    return;
  }

  const identity = identityOf(stat);
  const failuresBefore = walk.failureCount;
  await removeChildren(walk, spot, identity);
  if (walk.failureCount > failuresBefore) return; // rmdir cannot succeed; do not add noise
  const error = await attempt(
    walk,
    spot,
    // On a link swapped in at the last moment this fails or removes only the link.
    () => walk.fs.rmdir(spot.via),
    // Something was written while we were deleting: clear it and try again.
    async (code) => {
      if (code === "ENOTEMPTY") await removeChildren(walk, spot, identity);
    },
  );
  if (error === undefined) walk.dirs += 1;
  else recordFailure(walk, spot.logical, error);
}

/**
 * Empties one directory. The directory is opened and checked against what
 * was examined, listed, and then verified again BEFORE the listing is used:
 * a listing read from a directory that is no longer the examined one inside
 * the root is discarded.
 */
async function removeChildren(walk: Walk, spot: Spot, identity: string | null): Promise<void> {
  const entered: { level?: Level; names: string[] } = { names: [] };
  const error = await attempt(walk, spot, async () => {
    const level = await enterDirectory(walk.fs, spot.logical, spot.via, identity);
    try {
      entered.names = await walk.fs.readdir(level.base);
    } catch (readError) {
      await level.close().catch(() => undefined);
      throw readError;
    }
    entered.level = level;
  });
  if (error !== undefined) {
    if (error instanceof SwappedError) abort(walk, spot.logical, error);
    else recordFailure(walk, spot.logical, error);
    return;
  }
  const level = entered.level;
  if (level === undefined) return; // the directory vanished before it was opened
  try {
    if (!(await confirm(walk, level))) return;
    for (const name of entered.names) {
      if (walk.aborted) return;
      await removeEntry(walk, level, name);
    }
  } finally {
    // Closed before the caller removes the directory itself.
    await level.close().catch(() => undefined);
  }
}

const NOTHING_THERE: RemoveTreeResult = Object.freeze({
  existed: false,
  removed: true,
  bytes: 0,
  files: 0,
  dirs: 0,
  links: 0,
  failures: [],
  failureCount: 0,
});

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
 * - A directory that is swapped for a link or for another directory while
 *   the walk is running stops the walk with an `ESWAPPED` failure; what the
 *   link points to is not listed for deletion.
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
  const fs = options.fs ?? NODE_REMOVE_FS;
  // Resolve links in the PARENT chain only. The target's own last segment is
  // deliberately not resolved: if it is a link, the link is what gets removed.
  let realRoot: string;
  let realParent: string;
  try {
    realRoot = await fs.realpath(path.resolve(options.root));
    realParent = await fs.realpath(path.dirname(path.resolve(target)));
  } catch (error) {
    if (errorCode(error) === "ENOENT") return NOTHING_THERE;
    throw error;
  }
  if (!isInsideOrEqual(realRoot, realParent)) {
    throw new UnsafePathError(
      `refusing to remove ${target}: its parent resolves outside ${options.root}`,
      target,
    );
  }
  const walk: Walk = {
    fs,
    realRoot,
    aborted: false,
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

  let name = path.basename(path.resolve(target));
  let parentIdentity: string | null;
  try {
    const stat = await fs.lstat(path.join(realParent, name));
    if (stat.isDirectory() && !stat.isSymbolicLink()) {
      // Use the file system's own spelling of the name (case, short names),
      // so that resolved paths can be compared exactly during the walk.
      const spelled = await fs.realpath(path.join(realParent, name));
      if (comparable(path.dirname(spelled)) === comparable(realParent)) {
        name = path.basename(spelled);
      }
    }
    parentIdentity = identityOf(await fs.lstat(realParent));
  } catch (error) {
    if (errorCode(error) === "ENOENT") return gone(false);
    throw error;
  }

  let parent: Level;
  try {
    parent = await enterDirectory(fs, realParent, realParent, parentIdentity);
  } catch (error) {
    if (error instanceof SwappedError) throw new UnsafePathError(error.message, target);
    // A parent that cannot be opened for reading can still be deleted from.
    const close = (): Promise<void> => Promise.resolve();
    parent = { logical: realParent, base: realParent, identity: null, anchored: false, close };
  }
  try {
    await removeEntry(walk, parent, name);
  } finally {
    await parent.close().catch(() => undefined);
  }
  return gone(true);
}

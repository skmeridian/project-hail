/**
 * Confinement checks for recursive removal: is a path inside the root, and is
 * the directory being walked still the directory that was examined?
 *
 * The second question exists because a live process can swap a directory for
 * a link (or a junction) between the moment the walk looks at it and the
 * moment the walk lists it. A listing read through such a link names entries
 * outside the root, and deleting them by path would follow the link. So a
 * directory is entered in three steps: open it without following a link where
 * the platform can, check that what was opened is what was examined, and
 * after listing it check again that its resolved path is unchanged and inside
 * the root. A listing that fails the check is thrown away, never acted on.
 *
 * On Linux the walk goes further and addresses every entry through the opened
 * directory itself, so a later swap of the path cannot redirect a delete at
 * all. Elsewhere Node offers no such addressing; there the path is re-checked
 * before each entry, which narrows the window but cannot close it. That is
 * why processes are always stopped before the paths they write to.
 */
import { constants } from "node:fs";
import * as nodeFs from "node:fs/promises";
import path from "node:path";

/** Reads the `code` of a Node system error without trusting its shape. */
export function errorCode(error: unknown): string {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = error.code;
    if (typeof code === "string") return code;
  }
  return "UNKNOWN";
}

/** A path in the form used for comparison: resolved, and lower case on Windows. */
export function comparable(target: string): string {
  const resolved = path.resolve(target);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * True when `target` is strictly inside `root` (not the root itself), judged
 * on the paths as written: no file-system access, `..` segments are resolved,
 * and comparison ignores case on Windows. Links are NOT resolved; use
 * `removeTree` for anything that deletes.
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

/** @throws {UnsafePathError} unless `target` is strictly inside an acceptable `root`, as written. */
export function assertConfined(root: string, target: string): void {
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

/** The error code reported when a directory changed under the walk. */
export const SWAPPED = "ESWAPPED";

/**
 * A directory was replaced (by a link, a junction or another directory)
 * while it was being removed. The walk stops: whoever did it is still
 * running, and nothing read after the swap can be trusted.
 */
export class SwappedError extends Error {
  override readonly name = "SwappedError";
  readonly code = SWAPPED;
  constructor(
    /** The directory that changed. */
    readonly target: string,
    detail: string,
  ) {
    super(`${SWAPPED}: ${target} changed while it was being removed (${detail})`);
  }
}

/** What the walk needs to know about one entry. */
export interface EntryStat {
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
  size: number;
  mode: number;
  /** Device and inode, where the platform reports them; together they identify the entry. */
  dev?: number;
  ino?: number;
}

/**
 * A directory held open so that it cannot be mistaken for another one.
 * Closing it is the caller's job, and must happen before the directory is
 * removed.
 */
export interface PinnedDir {
  /** Identity of the directory that was actually opened; null when unknown. */
  readonly identity: string | null;
  /**
   * A path that names the opened directory itself, whatever happens to the
   * path it was opened by. Null where the platform has no such thing.
   */
  readonly anchor: string | null;
  close(): Promise<void>;
}

/** The file-system operations the checks need. */
export interface ConfineFs {
  lstat(target: string): Promise<EntryStat>;
  realpath(target: string): Promise<string>;
  /**
   * Opens a directory WITHOUT following a link in its last segment. Resolves
   * to null where that is not possible; rejects (`ELOOP`, `ENOTDIR`) when the
   * path is not a real directory.
   */
  openDir?(target: string): Promise<PinnedDir | null>;
}

/** The identity of an entry (device and inode), or null when the platform gives none. */
export function identityOf(stat: { dev?: number; ino?: number }): string | null {
  if (stat.dev === undefined || stat.ino === undefined) return null;
  return `${String(stat.dev)}:${String(stat.ino)}`;
}

/**
 * Opens a directory for the walk on the real file system. POSIX only: the
 * open refuses a link, and holding the handle keeps the inode from being
 * reused, so the identity stays meaningful. Windows has no equivalent open
 * through Node, and an open handle there would block the removal itself.
 */
export async function openDirPinned(target: string): Promise<PinnedDir | null> {
  const flags: Readonly<Record<string, number | undefined>> = constants;
  const directory = flags["O_DIRECTORY"];
  const noFollow = flags["O_NOFOLLOW"];
  if (process.platform === "win32" || directory === undefined || noFollow === undefined) {
    return null;
  }
  const handle = await nodeFs.open(target, constants.O_RDONLY | directory | noFollow);
  try {
    const identity = identityOf(await handle.stat());
    let anchor: string | null = null;
    if (process.platform === "linux" && identity !== null) {
      // The kernel resolves this name to the open directory itself. Use it
      // only when it demonstrably does (procfs may be absent or restricted).
      const candidate = `/proc/self/fd/${String(handle.fd)}`;
      const seen = await nodeFs.stat(candidate).then(identityOf, () => null);
      if (seen === identity) anchor = candidate;
    }
    return { identity, anchor, close: () => handle.close() };
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}

/** One directory the walk is inside. */
export interface Level {
  /** Its real path: what is reported and what is re-verified. */
  readonly logical: string;
  /** The path entries are addressed through: the anchor when there is one. */
  readonly base: string;
  readonly identity: string | null;
  /** True when `base` names the opened directory itself, so a path swap cannot redirect it. */
  readonly anchored: boolean;
  close(): Promise<void>;
}

const NOT_A_DIRECTORY = new Set(["ELOOP", "ENOTDIR", "EMLINK"]);

/**
 * Enters a directory that was just examined: opens it without following a
 * link and checks that the directory opened is the one examined.
 *
 * @param via the path to open it by (through the parent's anchor, if any).
 * @param expected identity from the examination; null when unknown.
 * @throws {SwappedError} when it is no longer that directory.
 */
export async function enterDirectory(
  fs: ConfineFs,
  logical: string,
  via: string,
  expected: string | null,
): Promise<Level> {
  let pinned: PinnedDir | null;
  try {
    pinned = fs.openDir === undefined ? null : await fs.openDir(via);
  } catch (error) {
    if (NOT_A_DIRECTORY.has(errorCode(error))) {
      throw new SwappedError(logical, "it is no longer a directory");
    }
    throw error;
  }
  if (pinned === null) {
    const close = (): Promise<void> => Promise.resolve();
    return { logical, base: via, identity: expected, anchored: false, close };
  }
  if (expected !== null && pinned.identity !== null && pinned.identity !== expected) {
    await pinned.close().catch(() => undefined);
    throw new SwappedError(logical, "another directory took its place");
  }
  return {
    logical,
    base: pinned.anchor ?? via,
    identity: pinned.identity ?? expected,
    anchored: pinned.anchor !== null,
    close: () => pinned.close(),
  };
}

/**
 * Checks that a directory being walked is still where and what it was: its
 * path resolves to itself (no link anywhere in it), inside the root, and it
 * is the same real directory that was entered.
 *
 * @returns false when the directory no longer exists: nothing to do there.
 * @throws {SwappedError} when something else stands in its place.
 */
export async function verifyDirectory(
  fs: ConfineFs,
  realRoot: string,
  level: Level,
): Promise<boolean> {
  let real: string;
  let stat: EntryStat;
  try {
    real = await fs.realpath(level.logical);
    stat = await fs.lstat(level.logical);
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT") return false;
    if (NOT_A_DIRECTORY.has(code)) {
      throw new SwappedError(level.logical, "its path no longer leads to a directory");
    }
    throw error;
  }
  if (comparable(real) !== comparable(level.logical)) {
    throw new SwappedError(level.logical, "a link now stands in its path");
  }
  if (!isInsideOrEqual(realRoot, real)) {
    throw new SwappedError(level.logical, "it now resolves outside the root");
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new SwappedError(level.logical, "it is no longer a directory");
  }
  const identity = identityOf(stat);
  if (level.identity !== null && identity !== null && identity !== level.identity) {
    throw new SwappedError(level.logical, "another directory took its place");
  }
  return true;
}

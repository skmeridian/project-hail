/**
 * Disk measurements for the cleanup code: free space of a file system, the
 * size of a tree, and byte-size text. Measuring never follows a link, so a
 * link inside a managed directory cannot make an outside tree look like ours.
 */
import * as nodeFs from "node:fs/promises";
import path from "node:path";

import { errorCode } from "./fsRemove.js";

/** Free and total space of the file system holding a path. */
export interface DiskSpace {
  readonly totalBytes: number;
  /** Bytes an unprivileged process can still write (not the root-reserved total). */
  readonly freeBytes: number;
}

/** The slice of `node:fs/promises` that measuring needs; injectable for tests. */
export interface MeasureFs {
  lstat(target: string): Promise<{
    isDirectory(): boolean;
    isSymbolicLink(): boolean;
    size: number;
    mtimeMs: number;
  }>;
  readdir(target: string): Promise<string[]>;
}

/** What kind of entry a measured path is. Links are never followed. */
export type EntryType = "dir" | "file" | "link";

/** The size of a tree, measured without following links. */
export interface TreeMeasure {
  readonly exists: boolean;
  /** Type of the measured path itself; `file` for anything that is neither dir nor link. */
  readonly type: EntryType;
  /** Sum of regular file sizes. Links count as zero. */
  readonly bytes: number;
  readonly files: number;
  readonly dirs: number;
  /**
   * The newest modification time of any entry in the tree, including the top
   * entry: "when was anything here last written". Zero when nothing exists.
   */
  readonly newestMtimeMs: number;
  /**
   * False when part of the tree could not be read. The numbers are then lower
   * bounds, and a caller deciding to DELETE on age must not trust them.
   */
  readonly complete: boolean;
}

/**
 * Reads free and total space for the file system containing `target`.
 * Works on Linux, macOS and Windows. Returns `null` when the path cannot be
 * inspected, so the caller decides what an unreadable disk means instead of
 * acting on a made-up number.
 */
export async function readDiskSpace(
  target: string,
  statfs: (
    target: string,
  ) => Promise<{ bsize: number; blocks: number; bavail: number }> = nodeFs.statfs,
): Promise<DiskSpace | null> {
  try {
    const stats = await statfs(target);
    const totalBytes = stats.bsize * stats.blocks;
    const freeBytes = stats.bsize * stats.bavail;
    if (!Number.isFinite(totalBytes) || !Number.isFinite(freeBytes)) return null;
    return { totalBytes, freeBytes };
  } catch {
    return null;
  }
}

/**
 * Measures a file or directory tree without following links.
 * A missing path is `{ exists: false }`, not an error, because the caller is
 * usually checking something that may already have been cleaned up.
 */
export async function measureTree(target: string, fs: MeasureFs = nodeFs): Promise<TreeMeasure> {
  const total = { bytes: 0, files: 0, dirs: 0, newestMtimeMs: 0, complete: true };
  let topType: EntryType = "file";
  let exists = true;

  // Iterative walk: a deep tree must not overflow the stack.
  const pending: string[] = [target];
  let first = true;
  while (pending.length > 0) {
    const current = pending.pop();
    if (current === undefined) break;
    const isTop = first;
    first = false;
    let stat;
    try {
      stat = await fs.lstat(current);
    } catch (error) {
      if (isTop && errorCode(error) === "ENOENT") exists = false;
      else if (errorCode(error) !== "ENOENT") total.complete = false;
      continue;
    }
    total.newestMtimeMs = Math.max(total.newestMtimeMs, stat.mtimeMs);
    if (stat.isSymbolicLink()) {
      if (isTop) topType = "link";
      continue;
    }
    if (!stat.isDirectory()) {
      total.files += 1;
      total.bytes += stat.size;
      continue;
    }
    if (isTop) topType = "dir";
    total.dirs += 1;
    try {
      for (const name of await fs.readdir(current)) pending.push(path.join(current, name));
    } catch (error) {
      if (errorCode(error) !== "ENOENT") total.complete = false;
    }
  }
  return { exists, type: topType, ...total };
}

const UNITS: ReadonlyMap<string, number> = new Map([
  ["", 1],
  ["b", 1],
  ["k", 1024],
  ["kb", 1000],
  ["kib", 1024],
  ["m", 1024 ** 2],
  ["mb", 1000 ** 2],
  ["mib", 1024 ** 2],
  ["g", 1024 ** 3],
  ["gb", 1000 ** 3],
  ["gib", 1024 ** 3],
  ["t", 1024 ** 4],
  ["tb", 1000 ** 4],
  ["tib", 1024 ** 4],
]);

/**
 * Parses a byte size such as `512`, `200MB`, `10 GiB` or `1.5g`. Decimal
 * units (`kB`, `MB`, `GB`, `TB`) are powers of 1000; binary units (`KiB`,
 * `MiB`, ...) and the bare letters `k`, `m`, `g`, `t` are powers of 1024.
 * Returns `null` for anything else: a mistyped disk budget must be rejected,
 * never silently read as zero or as unlimited.
 */
export function parseByteSize(text: string): number | null {
  const match = /^\s*([0-9]+(?:\.[0-9]+)?)\s*([a-z]*)\s*$/iu.exec(text);
  if (match === null) return null;
  const factor = UNITS.get((match[2] ?? "").toLowerCase());
  if (factor === undefined) return null;
  const bytes = Math.round(Number(match[1]) * factor);
  return Number.isSafeInteger(bytes) ? bytes : null;
}

/** Formats a byte count for reports, in binary units with one decimal: `1.5 GiB`. */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "unknown";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return unit === 0 ? `${String(value)} B` : `${value.toFixed(1)} ${units[unit] ?? "B"}`;
}

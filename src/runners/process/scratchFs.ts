import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  rmSync,
} from "node:fs";
import type { BigIntStats } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";

import { writeHostFile } from "./hostWrite.js";
import { isInsideDir } from "./strays.js";

/** What reading an agent's result file came to. */
export type ResultRead =
  | { readonly status: "read"; readonly text: string }
  /** No file was written. */
  | { readonly status: "absent" }
  /** Something is there that must not be read; `reason` says what, without any content. */
  | { readonly status: "refused"; readonly reason: string };

/** Options of {@link ScratchFs.readResult}. */
export interface ResultReadOptions {
  /** The run's scratch directory; the file must really be inside it, with no link on the way. */
  readonly root: string;
  /** At most this many bytes are read, however large the file is. */
  readonly maxBytes: number;
  /** The whole read is abandoned after this long. */
  readonly timeoutMs: number;
}

/**
 * The file operations an agent run needs. Injected so runs are testable
 * without a disk.
 *
 * An agent can write anything into its scratch directory, so both read
 * operations treat what they find as hostile: only a regular file is read,
 * never a link, a pipe or a device.
 */
export interface ScratchFs {
  /** Creates a directory and its parents. */
  mkdir(dir: string): void;
  /** Group-writable and setgid, so the agent user can write what the host created. Optional. */
  share?(dir: string): void;
  /** Owner-only, so the agent user cannot read a host directory. Optional. */
  seal?(dir: string): void;
  /**
   * Replaces a file's content, creating it and its directories under `root`.
   *
   * Invariant (also of {@link ScratchFs.appendFile}): a host write never
   * lands on anything but a regular file that is really at `file`. No
   * directory from `root` down to the file is a link, the file itself is
   * never a link (it is opened without following one) or a second name of
   * another file, and what was opened is what was examined. Anything else
   * throws a `HostWriteRefusedError` and writes nothing.
   */
  writeFile(file: string, content: string, root: string): void;
  /**
   * The text of a regular file, or null when it does not exist, is anything
   * other than a regular file, or cannot be read. At most `maxBytes` bytes
   * are read: the bound is required, because the file is the agent's.
   */
  readFile(file: string, maxBytes: number): string | null;
  /**
   * Reads the result file an agent was asked to write.
   *
   * Invariants: only a regular file is read (a symbolic link, junction, pipe,
   * socket or device is refused, so the "result" can never be a file of the
   * host's, and a pipe can never block the worker); the file that is read is
   * the one that was examined (same file identity before the open, on the
   * open handle and after the read); no directory on the way is a link out
   * of the scratch directory; and the read ends within `timeoutMs`.
   */
  readResult(file: string, options: ResultReadOptions): Promise<ResultRead>;
  /** Appends to a file, creating it and its directories under `root`. Same invariant as `writeFile`. */
  appendFile(file: string, text: string, root: string): void;
  /** Removes a file or a directory tree. Missing is fine. */
  remove(target: string): void;
  /**
   * Takes write permission off a file or directory the host made and nobody
   * may change. Best effort where the system has no such permission (a
   * directory on Windows).
   */
  makeReadOnly(target: string): void;
}

const flag = (name: string): number =>
  (constants as unknown as Readonly<Record<string, number | undefined>>)[name] ?? 0;
/** Read-only; never through a link in the last component; never waiting on a pipe. Zero where the system lacks a flag. */
const OPEN_FLAGS = constants.O_RDONLY | flag("O_NOFOLLOW") | flag("O_NONBLOCK");
const CHUNK = 64 * 1024;

function sameFile(a: BigIntStats, b: BigIntStats): boolean {
  return a.ino === b.ino && a.dev === b.dev;
}

const refused = (reason: string): ResultRead => ({ status: "refused", reason });

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  return typeof error.code === "string" ? error.code : undefined;
}

async function readResultFile(file: string, options: ResultReadOptions): Promise<ResultRead> {
  let handle: FileHandle | undefined;
  try {
    let before: BigIntStats;
    try {
      before = await lstat(file, { bigint: true });
    } catch (error) {
      return errorCode(error) === "ENOENT"
        ? { status: "absent" }
        : refused("it cannot be examined");
    }
    if (!before.isFile()) return refused("it is not a regular file");
    const [realRoot, realFile] = await Promise.all([realpath(options.root), realpath(file)]);
    if (realFile !== path.join(realRoot, path.relative(options.root, file))) {
      return refused("it is reached through a link");
    }
    handle = await open(file, OPEN_FLAGS);
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || !sameFile(before, opened)) {
      return refused("it changed while it was being opened");
    }
    const chunks: Buffer[] = [];
    let total = 0;
    while (total < options.maxBytes) {
      const want = Math.min(CHUNK, options.maxBytes - total);
      const { bytesRead, buffer } = await handle.read(Buffer.alloc(want), 0, want, null);
      if (bytesRead === 0) break;
      chunks.push(buffer.subarray(0, bytesRead));
      total += bytesRead;
    }
    const after = await lstat(file, { bigint: true }).catch(() => null);
    if (after === null || !sameFile(opened, after)) {
      return refused("it was replaced while it was being read");
    }
    return { status: "read", text: Buffer.concat(chunks).toString("utf8") };
  } catch {
    return refused("it could not be read");
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/** The real {@link ScratchFs}. */
export const nodeScratchFs: ScratchFs = {
  mkdir: (dir) => void mkdirSync(dir, { recursive: true }),
  share: (dir) => chmodSync(dir, 0o2770),
  seal: (dir) => chmodSync(dir, 0o700),
  writeFile: (file, content, root) => writeHostFile(file, content, { root, mode: "replace" }),
  readFile: (file, maxBytes) => {
    let handle: number | undefined;
    try {
      const before = lstatSync(file, { bigint: true });
      if (!before.isFile()) return null;
      handle = openSync(file, OPEN_FLAGS);
      const opened = fstatSync(handle, { bigint: true });
      if (!opened.isFile() || !sameFile(before, opened)) return null;
      const chunks: Buffer[] = [];
      let total = 0;
      for (;;) {
        const want = Math.min(CHUNK, maxBytes - total);
        // A bound that is not a positive number reads nothing (NaN compares false).
        if (!(want > 0)) break;
        const chunk = Buffer.alloc(want);
        const got = readSync(handle, chunk, 0, want, null);
        if (got === 0) break;
        chunks.push(chunk.subarray(0, got));
        total += got;
      }
      return Buffer.concat(chunks).toString("utf8");
    } catch {
      return null;
    } finally {
      if (handle !== undefined) closeSync(handle);
    }
  },
  readResult: (file, options) => {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<ResultRead>((resolve) => {
      timer = setTimeout(() => resolve(refused("it could not be read in time")), options.timeoutMs);
    });
    return Promise.race([readResultFile(file, options), late]).finally(() => clearTimeout(timer));
  },
  appendFile: (file, text, root) => writeHostFile(file, text, { root, mode: "append" }),
  remove: (target) =>
    rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }),
  makeReadOnly: (target) => {
    chmodSync(target, lstatSync(target).isDirectory() ? 0o555 : 0o444);
  },
};

/**
 * Resolves a scratch-relative path from an adapter's plan.
 *
 * Invariant: the result is strictly inside the scratch directory, or null.
 * An absolute path, a `..` escape or the scratch directory itself is refused,
 * so a plan can never write, read or delete anything outside its own run.
 */
export function insideScratch(
  scratchDir: string,
  relative: string,
  platform: NodeJS.Platform,
): string | null {
  const lib = platform === "win32" ? path.win32 : path.posix;
  if (relative === "" || lib.isAbsolute(relative) || relative.includes("\0")) return null;
  const resolved = lib.resolve(scratchDir, relative);
  if (!isInsideDir(scratchDir, resolved, platform)) return null;
  return isInsideDir(resolved, scratchDir, platform) ? null : resolved;
}

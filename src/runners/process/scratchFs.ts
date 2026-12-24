import {
  appendFileSync,
  closeSync,
  mkdirSync,
  openSync,
  readSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import { isInsideDir } from "./strays.js";

/**
 * The file operations an agent run needs. Synchronous on purpose: they are
 * small, and a transcript line must be on disk before the next thing happens.
 * Injected so runs are testable without a disk.
 */
export interface ScratchFs {
  /** Creates a directory and its parents. */
  mkdir(dir: string): void;
  /** Writes a file, creating its directory. */
  writeFile(file: string, content: string): void;
  /**
   * The file's text, or null when it does not exist or cannot be read. With
   * `maxBytes`, at most that many bytes are read, however large the file is.
   */
  readFile(file: string, maxBytes?: number): string | null;
  /** Appends to a file, creating it and its directory. */
  appendFile(file: string, text: string): void;
  /** Removes a file or a directory tree. Missing is fine. */
  remove(target: string): void;
}

/** The real {@link ScratchFs}. */
export const nodeScratchFs: ScratchFs = {
  mkdir: (dir) => void mkdirSync(dir, { recursive: true }),
  writeFile: (file, content) => {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content, "utf8");
  },
  readFile: (file, maxBytes) => {
    let handle: number | undefined;
    try {
      handle = openSync(file, "r");
      const chunks: Buffer[] = [];
      let total = 0;
      for (;;) {
        const want = Math.min(64 * 1024, (maxBytes ?? Number.POSITIVE_INFINITY) - total);
        if (want <= 0) break;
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
  appendFile: (file, text) => {
    mkdirSync(path.dirname(file), { recursive: true });
    appendFileSync(file, text, "utf8");
  },
  remove: (target) =>
    rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }),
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

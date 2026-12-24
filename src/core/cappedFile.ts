/**
 * An append-only file that cannot grow without bound.
 *
 * Two modes:
 * - **cap** (`rotations: 0`, for a transcript): once `maxBytes` is reached a
 *   single marker line is written and everything after it is dropped. The
 *   beginning of a run is what explains it, so the beginning is kept.
 * - **rotate** (`rotations >= 1`, for a log): when the file is full it becomes
 *   `<name>.1`, older generations shift up, and the oldest is deleted. At most
 *   `maxBytes * (rotations + 1)` bytes exist at any time.
 */
import * as nodeFs from "node:fs/promises";

import { errorCode } from "../util/fsRemove.js";

/** Limits for a {@link CappedFile}. */
export interface CappedFileOptions {
  /** Size at which the file is capped or rotated. */
  readonly maxBytes: number;
  /** Older generations to keep. 0 caps instead of rotating. Default 0. */
  readonly rotations?: number;
}

/** See the module comment. Writes are serialised in call order. */
export class CappedFile {
  private size = 0;
  private dropped = 0;
  private marked = false;
  private queue: Promise<void> = Promise.resolve();

  private constructor(
    private readonly target: string,
    private handle: nodeFs.FileHandle,
    private readonly maxBytes: number,
    private readonly rotations: number,
  ) {}

  /** Opens (creating or appending to) `target`. */
  static async open(target: string, options: CappedFileOptions): Promise<CappedFile> {
    if (!Number.isSafeInteger(options.maxBytes) || options.maxBytes <= 0) {
      throw new TypeError("maxBytes must be a positive integer");
    }
    const handle = await nodeFs.open(target, "a");
    const file = new CappedFile(target, handle, options.maxBytes, options.rotations ?? 0);
    file.size = (await handle.stat()).size;
    return file;
  }

  /** Bytes dropped because the cap was reached (cap mode only). */
  get droppedBytes(): number {
    return this.dropped;
  }

  /** Appends a chunk, subject to the cap. Never grows the file past its limit. */
  write(chunk: string | Uint8Array): Promise<void> {
    const bytes = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    this.queue = this.queue.then(() => this.append(bytes));
    return this.queue;
  }

  /** Flushes pending writes and closes the file. */
  async close(): Promise<void> {
    await this.queue.catch(() => undefined);
    await this.handle.close();
  }

  private async append(bytes: Uint8Array): Promise<void> {
    if (this.size + bytes.byteLength <= this.maxBytes) {
      await this.handle.write(bytes);
      this.size += bytes.byteLength;
      return;
    }
    if (this.rotations > 0) {
      await this.rotate();
      // A single chunk larger than a whole file is cut, not allowed through.
      const fitting = bytes.subarray(0, this.maxBytes);
      await this.handle.write(fitting);
      this.size = fitting.byteLength;
      return;
    }
    this.dropped += bytes.byteLength;
    if (!this.marked) {
      this.marked = true;
      await this.handle.write(
        `\n[output capped at ${String(this.maxBytes)} bytes; the rest was dropped]\n`,
      );
    }
  }

  private async rotate(): Promise<void> {
    await this.handle.close();
    const generation = (index: number): string => `${this.target}.${String(index)}`;
    await nodeFs.rm(generation(this.rotations), { force: true });
    for (let index = this.rotations - 1; index >= 1; index -= 1) {
      await renameIfPresent(generation(index), generation(index + 1));
    }
    await renameIfPresent(this.target, generation(1));
    this.handle = await nodeFs.open(this.target, "a");
    this.size = 0;
  }
}

async function renameIfPresent(from: string, to: string): Promise<void> {
  try {
    await nodeFs.rename(from, to);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
}

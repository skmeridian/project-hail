import type { ScratchFs } from "../../src/runners/process/scratchFs.js";

/** An in-memory {@link ScratchFs}: files by path, a list of created directories and of removals. */
export class MemoryScratchFs implements ScratchFs {
  readonly files = new Map<string, string>();
  readonly dirs: string[] = [];
  readonly removed: string[] = [];
  /** When set, every append throws this (a disk that is full). */
  failAppends: Error | undefined;

  mkdir(dir: string): void {
    this.dirs.push(dir);
  }

  writeFile(file: string, content: string): void {
    this.files.set(file, content);
  }

  readFile(file: string, maxBytes?: number): string | null {
    const text = this.files.get(file);
    if (text === undefined) return null;
    return maxBytes === undefined ? text : Buffer.from(text).subarray(0, maxBytes).toString();
  }

  appendFile(file: string, text: string): void {
    if (this.failAppends !== undefined) throw this.failAppends;
    this.files.set(file, (this.files.get(file) ?? "") + text);
  }

  remove(target: string): void {
    this.removed.push(target);
    this.files.delete(target);
  }
}

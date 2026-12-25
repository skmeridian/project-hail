import type {
  ResultRead,
  ResultReadOptions,
  ScratchFs,
} from "../../src/runners/process/scratchFs.js";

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

  /** The root each host write named, by file. */
  readonly roots = new Map<string, string>();

  writeFile(file: string, content: string, root: string): void {
    this.roots.set(file, root);
    this.files.set(file, content);
  }

  readFile(file: string, maxBytes: number): string | null {
    const text = this.files.get(file);
    if (text === undefined) return null;
    return Buffer.from(text).subarray(0, maxBytes).toString();
  }

  /** When set, the next result read is refused with this reason. */
  refuseResult: string | undefined;

  readResult(file: string, options: ResultReadOptions): Promise<ResultRead> {
    if (this.refuseResult !== undefined) {
      return Promise.resolve({ status: "refused", reason: this.refuseResult });
    }
    const text = this.readFile(file, options.maxBytes);
    return Promise.resolve(text === null ? { status: "absent" } : { status: "read", text });
  }

  appendFile(file: string, text: string, root: string): void {
    if (this.failAppends !== undefined) throw this.failAppends;
    this.roots.set(file, root);
    this.files.set(file, (this.files.get(file) ?? "") + text);
  }

  /** Paths the host took write permission off. */
  readonly readOnly: string[] = [];

  makeReadOnly(target: string): void {
    this.readOnly.push(target);
  }

  remove(target: string): void {
    this.removed.push(target);
    // A tree: the target and everything under it.
    for (const file of [...this.files.keys()]) {
      const rest = file.slice(target.length);
      if (file === target || (file.startsWith(target) && /^[\\/]/u.test(rest))) {
        this.files.delete(file);
      }
    }
  }
}

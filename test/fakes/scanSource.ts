import type { ScanSource } from "../../src/security/scanCommand.js";

/**
 * In-memory {@link ScanSource}: a working tree, files at named refs, and one
 * diff per base ref. Records which ref the allow-list was read from so tests
 * can prove it came from the base.
 */
export class FakeScanSource implements ScanSource {
  readonly working = new Map<string, string>();
  readonly atRef = new Map<string, Map<string, string>>();
  readonly diffs = new Map<string, string>();
  readonly refReads: { ref: string; path: string }[] = [];

  setFileAt(ref: string, path: string, content: string): void {
    const files = this.atRef.get(ref) ?? new Map<string, string>();
    files.set(path, content);
    this.atRef.set(ref, files);
  }

  diffAgainst(base: string): string {
    const diff = this.diffs.get(base);
    if (diff === undefined) throw new Error(`unknown ref ${base}`);
    return diff;
  }

  trackedFiles(): readonly string[] {
    return [...this.working.keys()];
  }

  readWorkingFile(path: string): string | null {
    return this.working.get(path) ?? null;
  }

  readFileAt(ref: string, path: string): string | null {
    this.refReads.push({ ref, path });
    return this.atRef.get(ref)?.get(path) ?? null;
  }
}

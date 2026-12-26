import type { ScanResult, ScanResultStore, ScanSubject } from "../../src/core/scanResultsPg.js";
import type { Clock, JsonValue } from "../../src/core/types.js";

/** An in-memory {@link ScanResultStore}: one row per pull request and kind, aged by the given clock. */
export class MemoryScanResultStore implements ScanResultStore {
  readonly rows = new Map<
    string,
    ScanSubject & ScanResult & { readonly scannedAt: number; readonly kept?: unknown }
  >();
  /** Every lookup, in order. */
  readonly finds: { readonly subject: ScanSubject; readonly maxAgeMs: number | undefined }[] = [];
  /** When set, every save rejects with it. */
  failSave: Error | undefined;

  constructor(private readonly clock: Pick<Clock, "now">) {}

  find(subject: ScanSubject, maxAgeMs?: number): Promise<ScanResult | null> {
    this.finds.push({ subject, maxAgeMs });
    const row = this.exact(subject);
    if (row === undefined) return Promise.resolve(null);
    const age = this.clock.now().getTime() - row.scannedAt;
    if (maxAgeMs !== undefined && age >= maxAgeMs) return Promise.resolve(null);
    return Promise.resolve({ outcome: row.outcome, findings: row.findings });
  }

  scannedAt(subject: ScanSubject): Promise<string | null> {
    return Promise.resolve(this.exact(subject)?.scannedAt.toString() ?? null);
  }

  private exact(subject: ScanSubject) {
    const row = this.rows.get(rowKey(subject));
    const same =
      row?.head === subject.head &&
      row.base === subject.base &&
      row.configHash === subject.configHash;
    return same ? row : undefined;
  }

  cleanAtOtherBase(subject: ScanSubject, maxAgeMs?: number): Promise<string | null> {
    const row = this.rows.get(rowKey(subject));
    const young =
      row !== undefined &&
      (maxAgeMs === undefined || this.clock.now().getTime() - row.scannedAt < maxAgeMs);
    const other =
      young &&
      row.outcome === "clean" &&
      row.head === subject.head &&
      row.configHash === subject.configHash &&
      row.base !== subject.base;
    return Promise.resolve(other ? row.base : null);
  }

  moveToBase(_threadKey: string, subject: ScanSubject, from: string): Promise<boolean> {
    const row = this.exact({ ...subject, base: from });
    if (row?.outcome !== "clean") return Promise.resolve(false);
    this.rows.set(rowKey(subject), { ...row, base: subject.base });
    return Promise.resolve(true);
  }

  save(
    _threadKey: string,
    subject: ScanSubject,
    result: ScanResult,
    elapsedMs: number,
    kept?: JsonValue,
  ): Promise<void> {
    if (this.failSave !== undefined) return Promise.reject(this.failSave);
    const scannedAt = this.clock.now().getTime() - elapsedMs;
    const known = this.rows.get(rowKey(subject));
    if (known === undefined || known.scannedAt <= scannedAt) {
      this.rows.set(rowKey(subject), { ...subject, ...result, scannedAt, kept });
    }
    return Promise.resolve();
  }

  kept(subject: Omit<ScanSubject, "head" | "base">): Promise<unknown> {
    const row = this.rows.get(rowKey(subject));
    return Promise.resolve(row?.configHash === subject.configHash ? (row.kept ?? null) : null);
  }
}

const rowKey = ({ repoId, pr, kind }: Omit<ScanSubject, "head" | "base">): string =>
  JSON.stringify([repoId, pr, kind]);

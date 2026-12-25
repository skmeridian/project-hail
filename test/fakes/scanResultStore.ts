import type { ScanResult, ScanResultStore, ScanSubject } from "../../src/core/scanResultsPg.js";
import type { Clock } from "../../src/core/types.js";

/** An in-memory {@link ScanResultStore}: one row per pull request and kind, aged by the given clock. */
export class MemoryScanResultStore implements ScanResultStore {
  readonly rows = new Map<string, ScanSubject & ScanResult & { readonly scannedAt: number }>();
  /** Every lookup, in order. */
  readonly finds: { readonly subject: ScanSubject; readonly maxAgeMs: number | undefined }[] = [];
  /** When set, every save rejects with it. */
  failSave: Error | undefined;

  constructor(private readonly clock: Pick<Clock, "now">) {}

  find(subject: ScanSubject, maxAgeMs?: number): Promise<ScanResult | null> {
    this.finds.push({ subject, maxAgeMs });
    const row = this.rows.get(rowKey(subject));
    const same =
      row?.head === subject.head &&
      row.base === subject.base &&
      row.configHash === subject.configHash;
    if (!same) return Promise.resolve(null);
    const age = this.clock.now().getTime() - row.scannedAt;
    if (maxAgeMs !== undefined && age >= maxAgeMs) return Promise.resolve(null);
    return Promise.resolve({ outcome: row.outcome, findings: row.findings });
  }

  save(
    _threadKey: string,
    subject: ScanSubject,
    result: ScanResult,
    elapsedMs: number,
  ): Promise<void> {
    if (this.failSave !== undefined) return Promise.reject(this.failSave);
    const scannedAt = this.clock.now().getTime() - elapsedMs;
    const known = this.rows.get(rowKey(subject));
    if (known === undefined || known.scannedAt <= scannedAt) {
      this.rows.set(rowKey(subject), { ...subject, ...result, scannedAt });
    }
    return Promise.resolve();
  }
}

const rowKey = ({ repoId, pr, kind }: ScanSubject): string => JSON.stringify([repoId, pr, kind]);

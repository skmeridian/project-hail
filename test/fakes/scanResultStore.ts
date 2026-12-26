import type { ScanResult, ScanResultStore, ScanSubject } from "../../src/core/scanResultsPg.js";
import type { Clock, JsonValue } from "../../src/core/types.js";

type Row = ScanSubject &
  ScanResult & { readonly scannedAt: number; readonly kept?: unknown; readonly answer?: false };

/** An in-memory {@link ScanResultStore}: one row per pull request and kind, aged by the given clock. */
export class MemoryScanResultStore implements ScanResultStore {
  readonly rows = new Map<string, Row>();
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
    if (row?.answer === false) return undefined;
    const same =
      row?.head === subject.head &&
      row.base === subject.base &&
      row.configHash === subject.configHash;
    return same ? row : undefined;
  }

  cleanAtOtherBase(subject: ScanSubject, maxAgeMs?: number): Promise<string | null> {
    const row = this.rows.get(rowKey(subject));
    if (row?.answer === false) return Promise.resolve(null);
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
    const older = known === undefined || known.answer === false || known.scannedAt <= scannedAt;
    if (older) this.rows.set(rowKey(subject), { ...subject, ...result, scannedAt, kept });
    return Promise.resolve();
  }

  keep(
    _threadKey: string,
    subject: Omit<ScanSubject, "head" | "base">,
    kept: JsonValue,
  ): Promise<void> {
    const known = this.rows.get(rowKey(subject));
    if (known !== undefined && known.answer !== false) {
      if (known.configHash === subject.configHash) {
        this.rows.set(rowKey(subject), { ...known, kept });
      }
      return Promise.resolve();
    }
    // Not an answer: find and cleanAtOtherBase ignore it. The head column has to be non-empty.
    this.rows.set(rowKey(subject), {
      ...subject,
      ...{ head: "-", base: "-", outcome: "blocked", findings: [], answer: false },
      scannedAt: this.clock.now().getTime(),
      kept,
    });
    return Promise.resolve();
  }

  kept(subject: Omit<ScanSubject, "head" | "base">): Promise<unknown> {
    const row = this.rows.get(rowKey(subject));
    return Promise.resolve(row?.configHash === subject.configHash ? (row.kept ?? null) : null);
  }
}

const rowKey = ({ repoId, pr, kind }: Omit<ScanSubject, "head" | "base">): string =>
  JSON.stringify([repoId, pr, kind]);

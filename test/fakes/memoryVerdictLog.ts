import type { VerdictLog, VerdictRecord } from "../../src/core/types.js";

/**
 * In-memory {@link VerdictLog}: append-only, `seq` grows by one per record
 * within a thread, and readers take the newest record of each source.
 * `failReads` makes every read throw, to prove callers fail closed.
 */
export class MemoryVerdictLog implements VerdictLog {
  failReads = false;
  private readonly rows: VerdictRecord[] = [];

  constructor(private readonly now: () => Date = () => new Date()) {}

  private read(threadKey: string): VerdictRecord[] {
    if (this.failReads) throw new Error("verdict log unavailable");
    return this.rows.filter((row) => row.threadKey === threadKey);
  }

  record(verdict: Omit<VerdictRecord, "recordedAt" | "seq">): Promise<void> {
    const seq = this.rows.filter((row) => row.threadKey === verdict.threadKey).length + 1;
    this.rows.push({ ...verdict, recordedAt: this.now(), seq });
    return Promise.resolve();
  }

  async atHead(threadKey: string, headSha: string): Promise<VerdictRecord[]> {
    const newest = new Map<string, VerdictRecord>();
    for (const row of await this.history(threadKey)) {
      if (row.headSha === headSha) newest.set(row.source, row);
    }
    return [...newest.values()];
  }

  async latest(threadKey: string, source: string): Promise<VerdictRecord | null> {
    return (await this.history(threadKey, source)).at(-1) ?? null;
  }

  history(threadKey: string, source?: string): Promise<VerdictRecord[]> {
    try {
      const rows = this.read(threadKey);
      return Promise.resolve(source === undefined ? rows : rows.filter((r) => r.source === source));
    } catch (err) {
      return Promise.reject(err as Error);
    }
  }
}

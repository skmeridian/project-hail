import type { NewResource, ResourceRecord } from "../../src/core/types.js";
import type { ProcessLedger } from "../../src/runners/process/tracked.js";

/**
 * An in-memory resource ledger, as far as creators use it. It keeps every row
 * and a journal of calls so a test can assert "registered before created" and
 * "released at the end".
 */
export class MemoryResourceTracker implements ProcessLedger {
  readonly rows = new Map<string, ResourceRecord>();
  /** Every call in order, as `register:<id>`, `locator:<id>=<value>`, `release:<id>`, `extend:<id>`. */
  readonly journal: string[] = [];
  /** When set, the next `register` rejects with this error. */
  failNextRegister: Error | undefined;
  private nextId = 1;

  register(resource: NewResource): Promise<ResourceRecord> {
    const failure = this.failNextRegister;
    this.failNextRegister = undefined;
    if (failure !== undefined) return Promise.reject(failure);
    const record: ResourceRecord = {
      ...resource,
      id: `res-${String(this.nextId++)}`,
      state: "active",
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
      releasedAt: null,
    };
    this.rows.set(record.id, record);
    this.journal.push(`register:${record.id}`);
    return Promise.resolve(record);
  }

  setLocator(resourceId: string, locator: string): Promise<boolean> {
    const row = this.rows.get(resourceId);
    if (row?.state !== "active") return Promise.resolve(false);
    this.rows.set(resourceId, { ...row, locator });
    this.journal.push(`locator:${resourceId}=${locator}`);
    return Promise.resolve(true);
  }

  release(resourceId: string): Promise<void> {
    const row = this.rows.get(resourceId);
    if (row !== undefined && row.state !== "released") {
      this.rows.set(resourceId, {
        ...row,
        state: "released",
        releasedAt: new Date("2026-01-01T00:00:01.000Z"),
      });
    }
    this.journal.push(`release:${resourceId}`);
    return Promise.resolve();
  }

  extend(resourceId: string, expiresAt: Date): Promise<void> {
    const row = this.rows.get(resourceId);
    if (row !== undefined) this.rows.set(resourceId, { ...row, expiresAt });
    this.journal.push(`extend:${resourceId}`);
    return Promise.resolve();
  }

  /** Rows not yet released. Empty at the end of a test means nothing leaked. */
  active(): ResourceRecord[] {
    return [...this.rows.values()].filter((row) => row.state !== "released");
  }
}

import type {
  HoldingTracker,
  NewResource,
  ResourceIntent,
  ResourceOwner,
  ResourceRecord,
  TwoPhaseResourceTracker,
} from "../../src/core/types.js";

/**
 * An in-memory resource ledger, as far as creators use it (both phases). It keeps every row
 * and a journal of calls so a test can assert "registered before created" and
 * "released at the end".
 */
export class MemoryResourceTracker implements TwoPhaseResourceTracker, HoldingTracker {
  readonly rows = new Map<string, ResourceRecord>();
  /** Every call in order, as `register:<id>`, `intent:<id>`, `attach:<id>=<locator>`, `release:<id>`, `extend:<id>`, `hold:<id>`. */
  readonly journal: string[] = [];
  /** When set, the next `register` rejects with this error. */
  failNextRegister: Error | undefined;
  /** Every intent as it was given. */
  readonly intents: ResourceIntent[] = [];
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

  registerIntent(intent: ResourceIntent): Promise<ResourceRecord> {
    this.intents.push(intent);
    const failure = this.failNextRegister;
    this.failNextRegister = undefined;
    if (failure !== undefined) return Promise.reject(failure);
    const record: ResourceRecord = {
      ...intent,
      locator: "",
      id: `res-${String(this.nextId++)}`,
      state: "active",
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
      releasedAt: null,
    };
    this.rows.set(record.id, record);
    this.journal.push(`intent:${record.id}`);
    return Promise.resolve(record);
  }

  attach(resourceId: string, locator: string, generation: string): Promise<void> {
    const row = this.rows.get(resourceId);
    if (row?.state === "active") this.rows.set(resourceId, { ...row, locator, generation });
    this.journal.push(`attach:${resourceId}=${locator}`);
    return Promise.resolve();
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

  hold(resourceId: string, holder: ResourceOwner): Promise<boolean> {
    this.journal.push(`hold:${resourceId}=${holder.kind}:${holder.id}`);
    return Promise.resolve(this.rows.get(resourceId)?.state === "active");
  }

  /** Rows not yet released. Empty at the end of a test means nothing leaked. */
  active(): ResourceRecord[] {
    return [...this.rows.values()].filter((row) => row.state !== "released");
  }
}

import type { ProcessedEventKey, ProcessedEventStore } from "../../src/core/types.js";

/**
 * In-memory `ProcessedEventStore`. Keys are compared field by field, like
 * the primary key of the table. `failNext` makes the next call of that
 * method reject, to model a lost database.
 */
export class MemoryProcessedEventStore implements ProcessedEventStore {
  readonly rows = new Map<string, { deliveryId: string; at: Date }>();
  failNext: "has" | "record" | null = null;

  private static id(key: ProcessedEventKey): string {
    return JSON.stringify([key.forgeId, key.repo, key.objectId, key.editVersion]);
  }

  private fails(method: "has" | "record"): boolean {
    if (this.failNext !== method) return false;
    this.failNext = null;
    return true;
  }

  has(key: ProcessedEventKey): Promise<boolean> {
    if (this.fails("has")) return Promise.reject(new Error("processed-event store unavailable"));
    return Promise.resolve(this.rows.has(MemoryProcessedEventStore.id(key)));
  }

  record(key: ProcessedEventKey, deliveryId: string, at: Date): Promise<boolean> {
    if (this.fails("record")) return Promise.reject(new Error("processed-event store unavailable"));
    const id = MemoryProcessedEventStore.id(key);
    if (this.rows.has(id)) return Promise.resolve(false);
    this.rows.set(id, { deliveryId, at });
    return Promise.resolve(true);
  }
}

import { createPgBuildItemStore } from "./buildItemsPg.js";
import type { BuildItemKey, BuildItemPatch, BuildItemState } from "./buildItems.js";
import type { Queryable } from "./db.js";
import { upsertJob } from "./queueSql.js";
import type { NewJob } from "./types.js";

/** What leaving a planning or building slot needs from the database: one transaction. */
export interface SlotDb {
  transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T>;
}

export interface LeaveSlot {
  readonly key: BuildItemKey;
  readonly revision: number;
  readonly from: "planning" | "building" | "opening";
  readonly to: Exclude<BuildItemState, "planning" | "building">;
  readonly patch?: BuildItemPatch;
  /** The look for the issue that is now next, or null when none is waiting. */
  readonly next: NewJob | null;
  /** Names this enqueue, so that a repeated one is not applied twice. */
  readonly enqueueId: string;
}

/**
 * Moves an issue out of `from` and queues the look for the next one, both
 * or neither. A crash between the two would leave the repository idle.
 * @returns false when the row has moved on, as after a late answer; then
 *   nothing is queued.
 */
export async function leaveSlot(db: SlotDb, input: LeaveSlot): Promise<boolean> {
  return db.transaction(async (tx) => {
    const store = createPgBuildItemStore(tx);
    const moved = await store.compareAndSet(
      input.key,
      input.from,
      input.revision,
      input.to,
      input.patch,
    );
    if (moved && input.next !== null) {
      await upsertJob(tx, input.next, undefined, {}, input.enqueueId);
    }
    return moved;
  });
}

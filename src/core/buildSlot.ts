import { createPgBuildItemStore } from "./buildItemsPg.js";
import { countOpenByHail } from "./buildItems.js";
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
  readonly from: "planning" | "building" | "ready" | "opening" | "stopped";
  readonly to: Exclude<BuildItemState, "planning" | "building">;
  readonly patch?: BuildItemPatch;
  /** The look for the issue that is now next, or null when none is waiting. */
  readonly next: NewJob | null;
  /** Names this enqueue, so that a repeated one is not applied twice. */
  readonly enqueueId: string;
  /** Only while fewer than `most` pull requests by Hail are open. `listed` are those the code host shows. */
  readonly room?: { readonly listed: readonly number[]; readonly most: number };
}

/** Undoes the move: another issue took the last place. */
class NoRoom extends Error {}

/**
 * Moves an issue out of `from` and queues the look for the next one, both
 * or neither. A crash between the two would leave the repository idle.
 * @returns false when the row has moved on, as after a late answer, or when
 *   there is no room; then nothing is written or queued.
 */
export async function leaveSlot(db: SlotDb, input: LeaveSlot): Promise<boolean> {
  try {
    return await leave(db, input);
  } catch (error) {
    if (error instanceof NoRoom) return false;
    throw error;
  }
}

async function leave(db: SlotDb, input: LeaveSlot): Promise<boolean> {
  return db.transaction(async (tx) => {
    const store = createPgBuildItemStore(tx);
    const moved = await store.compareAndSet(
      input.key,
      input.from,
      input.revision,
      input.to,
      input.patch,
    );
    const { room, key } = input;
    if (moved && room !== undefined) {
      // After the write, which locks first what every write locks first. Whoever
      // waits here counts what the one before committed.
      await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
        `hail.build-place:${key.forge}@${key.repoId}`,
      ]);
      const count = countOpenByHail(room.listed, await store.list(key));
      if (!count.known || count.value > room.most) throw new NoRoom("no place is free");
    }
    if (moved && input.next !== null) {
      await upsertJob(tx, input.next, undefined, {}, input.enqueueId);
    }
    return moved;
  });
}

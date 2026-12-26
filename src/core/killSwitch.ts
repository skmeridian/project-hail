import type { StopEffects } from "./breakerClear.js";
import type { Db } from "./db.js";
import { supersededOutcome } from "./jobRow.js";
import { lockRuntimeKey, writeRuntimeKey } from "./runtimeConfig.js";
import type { JsonValue, RuntimeConfigStore } from "./types.js";

/** Runtime-configuration key: `true` stops every merge by every instance on this database. */
export const RUNTIME_KEY_KILL_SWITCH = "merge.kill_switch";

/**
 * The reason of the stop, which the merge gives its notice, and stores in
 * the job that waits (`payload.waitsFor`).
 */
export const KILL_SWITCH_REASON = "kill-switch";

/** The reason a merge ends with when the switch stayed unreadable through every try. */
export const KILL_SWITCH_UNREAD = "kill-switch-unreadable";

/** In the payload of the job that follows Hail's entry in a merge queue (`payload.waitsFor`). */
export const FOLLOWS_QUEUE = "merge-queue";

const isOn = (value: JsonValue | null): boolean => value !== null && value !== false;

/**
 * Whether an operator has stopped all merging.
 *
 * Invariants (fail closed):
 * - It reads through on every call and caches nothing, so a stop reaches the
 *   next merge decision on every host.
 * - Only an unset key and `false` mean "not stopped". Any other value, also
 *   one this build does not understand, means stopped.
 * - A failed read rejects. The caller must not merge then, and must not say
 *   that an operator stopped it, because nobody knows that.
 */
export async function killSwitchOn(config: Pick<RuntimeConfigStore, "get">): Promise<boolean> {
  return isOn(await config.get(RUNTIME_KEY_KILL_SWITCH));
}

const WAKE = `UPDATE job SET available_at = now(), updated_at = now()
  WHERE kind = 'run.merge' AND state = 'queued' AND available_at > now()
    AND payload->>'waitsFor' = $1`;

/**
 * Makes the looks due now that follow Hail's merge-queue entries in these
 * threads. Like the kill switch it only makes due what is queued already, and
 * each of those jobs checks for itself what it may do. Safe to repeat.
 *
 * @returns how many jobs it made due.
 */
export async function wakeQueueLooks(
  db: Pick<Db, "query">,
  threadKeys: readonly string[],
): Promise<number> {
  const { rowCount } = await db.query(`${WAKE} AND thread_key = ANY($2)`, [
    FOLLOWS_QUEUE,
    [...threadKeys],
  ]);
  return rowCount;
}

/** What {@link setKillSwitch} did. */
export interface KillSwitchChange {
  /** False when the switch already stood as asked. */
  readonly changed: boolean;
  /** Lifted: merges that waited for the switch and are due now. Switched on: merge-queue entries looked at now. */
  readonly woken: number;
}

/**
 * Stops all merging, or allows it again and wakes the merges that waited.
 *
 * Invariants:
 * - The change, its audit row and the queue change are one transaction, so
 *   merging is never allowed again with its pull requests left behind.
 * - Lifting takes the stop back: its notice, if not posted yet, is dropped,
 *   and its records go, so a later stop at the same commit is told again and
 *   no person has the next move because of a stop that ended. A stop with
 *   another reason is left alone.
 * - There is one switch for the database, so this asks for no ownership lease
 *   and touches the threads of every instance: a stop must also work when the
 *   instance that owns a repository is gone. It decides nothing for them. It
 *   makes jobs due that exist already, each of which checks ownership and
 *   consent before it acts, and removes only what this very stop left behind.
 * - Stopping makes the jobs due that follow Hail's entries in a merge queue,
 *   which take them out.
 * - Lifting a switch that is off changes no setting and still wakes what waits.
 */
export function setKillSwitch(
  db: Db,
  on: boolean,
  actor: string,
  stops: StopEffects,
): Promise<KillSwitchChange> {
  return db.transaction(async (tx) => {
    const old = await lockRuntimeKey(tx, RUNTIME_KEY_KILL_SWITCH);
    const changed = isOn(old) !== on;
    if (changed) {
      await writeRuntimeKey(tx, RUNTIME_KEY_KILL_SWITCH, old, on ? true : null, actor);
    }
    if (on) {
      // What Hail already put into a merge queue must come out: look at those entries now.
      const due = await tx.query(WAKE, [FOLLOWS_QUEUE]);
      return { changed, woken: due.rowCount };
    }
    await tx.query(
      `UPDATE job SET state = 'done', outcome = $1::jsonb, finished_at = now(), updated_at = now()
       WHERE kind = 'run.notice' AND state = 'queued' AND payload->>'reason' = $2`,
      [JSON.stringify(supersededOutcome("kill-switch-off")), KILL_SWITCH_REASON],
    );
    await tx.query(
      `DELETE FROM effect WHERE state = 'confirmed'
         AND ((kind = $1 AND key = 'gate-blocked:' || $3 || ':' || head)
           OR (kind = $2 AND detail->>'reason' = $3)
           OR (kind = $4 AND starts_with(key, 'gate-blocked:' || $3 || ':')))`,
      [stops.notice, stops.terminal, KILL_SWITCH_REASON, stops.mention],
    );
    const woken = await tx.query(WAKE, [KILL_SWITCH_REASON]);
    return { changed, woken: woken.rowCount };
  });
}

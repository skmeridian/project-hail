import type { Db, Queryable, ReplaySafety } from "./db.js";
import { asJsonObject, fenceParams } from "./jobRow.js";
import { fencedWrite } from "./ownershipFence.js";
import type { FencedStoreOptions, WriteFence } from "./ownershipFence.js";
import { FENCE } from "./queueSql.js";
import { EffectNotSentError, LEFT_FIELD } from "./types.js";
import type { EffectLedger, EffectRecord, EffectState, JsonObject, Lease } from "./types.js";
import type { OnceOptions, OnceResult } from "./types.js";

/** The ledger operations {@link runOnce} drives. Any {@link EffectLedger} provides them. */
export type EffectSteps = Pick<
  EffectLedger,
  "reserve" | "markAttempted" | "confirm" | "release" | "get"
> & {
  /** True when a missing row does not prove that nothing was done: see {@link EffectLedgerOptions}. */
  readonly looksFirst?: boolean;
};

/**
 * The one implementation of `EffectStore.once`, shared by the Postgres
 * ledger and its fake so both make exactly the same decisions.
 *
 * The write function runs only after the effect was durably marked
 * `attempted` (and, with a lease, only while the lease still holds). If it
 * throws, the effect stays `attempted`: the request may have been applied,
 * so nothing is released and nothing is repeated blind. Only an
 * `EffectNotSentError` releases the key. An effect found `attempted` is
 * settled by the caller's probe, never by running the write again unprobed.
 * A ledger that may have forgotten writes (`looksFirst`) asks the probe also
 * when it has no row, or one that says that nothing was sent yet; a write
 * without a probe then runs as usual.
 */
export async function runOnce<T>(
  ledger: EffectSteps,
  threadKey: string,
  kind: string,
  key: string,
  fn: () => Promise<T>,
  options: OnceOptions<T> = {},
): Promise<OnceResult<T>> {
  if (ledger.looksFirst === true && options.probe !== undefined) {
    const known = (await ledger.get(threadKey, kind, key))?.state ?? "reserved";
    if (known === "reserved" && (await options.probe()).happened) {
      await ledger.confirm(threadKey, kind, key);
      return { ran: false, state: "confirmed" };
    }
  }
  let reservation = await ledger.reserve(threadKey, kind, key, options.head);
  if (!reservation.reserved) {
    const state = reservation.existing.state;
    if (state !== "attempted" || options.probe === undefined) return { ran: false, state };
    const probed = await options.probe();
    if (probed.happened) {
      await ledger.confirm(threadKey, kind, key);
      return { ran: false, state: "confirmed" };
    }
    // The read proved the earlier write did not happen: the key may be taken again.
    await ledger.release(threadKey, kind, key, true);
    reservation = await ledger.reserve(threadKey, kind, key, options.head);
    if (!reservation.reserved) return { ran: false, state: reservation.existing.state };
  }

  if (!(await ledger.markAttempted(threadKey, kind, key, options.lease))) {
    // Nothing was sent. If the reservation is still ours it is given back.
    const released = await ledger.release(threadKey, kind, key);
    if (released && options.lease !== undefined) return { ran: false, leaseLost: true };
    const current = await ledger.get(threadKey, kind, key);
    return current === null ? { ran: false } : { ran: false, state: current.state };
  }

  let value: T;
  try {
    value = await fn();
  } catch (err) {
    if (err instanceof EffectNotSentError) await ledger.release(threadKey, kind, key, true);
    throw err;
  }
  await ledger.confirm(threadKey, kind, key);
  return { ran: true, value };
}

const COLUMNS = `thread_key, kind, key, state, head, detail, updated_at, clock_timestamp() AS read_at`;

interface EffectRow {
  readonly thread_key: string;
  readonly kind: string;
  readonly key: string;
  readonly state: EffectState;
  readonly head: string | null;
  readonly detail: unknown;
  readonly updated_at: Date;
  readonly read_at: Date;
}

function toRecord(row: EffectRow): EffectRecord {
  return {
    threadKey: row.thread_key,
    kind: row.kind,
    key: row.key,
    state: row.state,
    head: row.head,
    detail: row.detail === null ? null : asJsonObject(row.detail),
    updatedAt: row.updated_at,
    readAt: row.read_at,
  };
}

/** Options every {@link EffectLedger} implementation shares. */
export interface EffectLedgerOptions {
  /**
   * A reservation that stayed `reserved` this long belongs to a process that
   * died before sending anything, and may be taken over. Never applies to an
   * `attempted` effect. Must exceed the longest time a healthy caller spends
   * between reserving and marking the attempt.
   */
  readonly staleReservationSeconds?: number;
  /**
   * The database was restored from a backup, so it may not know of a write
   * that was made. Then the code host is read before a write that has no row.
   */
  readonly looksFirst?: boolean;
}

/** Options for {@link PgEffectLedger}: the shared ones and the required ownership fence. */
export type PgEffectLedgerOptions = EffectLedgerOptions & FencedStoreOptions;

/** Default age after which an untouched reservation may be taken over. */
export const DEFAULT_STALE_RESERVATION_SECONDS = 900;

/**
 * The effect ledger on Postgres. Each transition is one statement that
 * states the state it expects, so concurrent workers cannot both move a row
 * and a replayed statement cannot apply twice.
 *
 * Every write runs behind the ownership fence, in the fence's transaction. A
 * `confirm` refused after the outward write was sent leaves the effect
 * `attempted`, which the new owner settles by probing.
 */
export class PgEffectLedger implements EffectLedger {
  private readonly fence: WriteFence;
  private readonly staleSeconds: number;
  readonly looksFirst: boolean;

  constructor(
    private readonly db: Db,
    options: PgEffectLedgerOptions,
  ) {
    this.fence = options.fence;
    this.looksFirst = options.looksFirst ?? false;
    this.staleSeconds = Math.max(
      1,
      options.staleReservationSeconds ?? DEFAULT_STALE_RESERVATION_SECONDS,
    );
  }

  once<T>(
    threadKey: string,
    kind: string,
    key: string,
    fn: () => Promise<T>,
    options?: OnceOptions<T>,
  ): Promise<OnceResult<T>> {
    return runOnce(this, threadKey, kind, key, fn, options);
  }

  async has(threadKey: string, kind: string, key: string): Promise<boolean> {
    return (await this.get(threadKey, kind, key))?.state === "confirmed";
  }

  /** @returns true when this call made the effect `confirmed`; false when it already was. */
  async record(
    threadKey: string,
    kind: string,
    key: string,
    detail?: JsonObject,
  ): Promise<boolean> {
    const result = await this.write(threadKey, "replay-safe", (tx) =>
      tx.query(
        `INSERT INTO effect (thread_key, kind, key, state, detail)
         VALUES ($1, $2, $3, 'confirmed', $4::jsonb)
         ON CONFLICT (thread_key, kind, key) DO UPDATE
           SET state = 'confirmed', detail = COALESCE(EXCLUDED.detail, effect.detail),
               updated_at = now()
           WHERE effect.state <> 'confirmed'`,
        [threadKey, kind, key, detail === undefined ? null : JSON.stringify(detail)],
      ),
    );
    return result.rowCount > 0;
  }

  async get(threadKey: string, kind: string, key: string): Promise<EffectRecord | null> {
    const result = await this.db.retry("replay-safe", () =>
      this.db.query<EffectRow>(
        `SELECT ${COLUMNS} FROM effect WHERE thread_key = $1 AND kind = $2 AND key = $3`,
        [threadKey, kind, key],
      ),
    );
    const row = result.rows[0];
    return row === undefined ? null : toRecord(row);
  }

  async list(
    kind: string,
    where: { readonly threadKey: string } | { readonly keys: readonly string[] },
  ): Promise<EffectRecord[]> {
    const byThread = "threadKey" in where;
    if (!byThread && where.keys.length === 0) return [];
    const result = await this.db.retry("replay-safe", () =>
      this.db.query<EffectRow>(
        byThread
          ? `SELECT ${COLUMNS} FROM effect WHERE kind = $1 AND thread_key = $2`
          : `SELECT ${COLUMNS} FROM effect WHERE kind = $1 AND key = ANY($2::text[])`,
        [kind, byThread ? where.threadKey : [...where.keys]],
      ),
    );
    return result.rows.map(toRecord);
  }

  /**
   * Not replayed after a connection loss of unknown outcome: a replay would
   * find its own reservation and could not tell it from another worker's.
   * The reservation left behind is `reserved`, so it expires and is taken over.
   */
  reserve(
    threadKey: string,
    kind: string,
    key: string,
    head?: string,
  ): Promise<
    { readonly reserved: true } | { readonly reserved: false; readonly existing: EffectRecord }
  > {
    return this.write(threadKey, "no-replay", async (tx) => {
      for (let round = 0; round < 4; round += 1) {
        const taken = await tx.query(
          `INSERT INTO effect (thread_key, kind, key, state, head)
           VALUES ($1, $2, $3, 'reserved', $4)
           ON CONFLICT (thread_key, kind, key) DO UPDATE
             SET head = EXCLUDED.head, created_at = now(), updated_at = now()
             WHERE effect.state = 'reserved'
               AND effect.updated_at < now() - make_interval(secs => $5)`,
          [threadKey, kind, key, head ?? null, this.staleSeconds],
        );
        if (taken.rowCount > 0) return { reserved: true } as const;
        const existing = await tx.query<EffectRow>(
          `SELECT ${COLUMNS} FROM effect WHERE thread_key = $1 AND kind = $2 AND key = $3`,
          [threadKey, kind, key],
        );
        const row = existing.rows[0];
        // The row can be released between the two statements; then try again.
        if (row !== undefined) return { reserved: false, existing: toRecord(row) } as const;
      }
      throw new Error("effect reservation kept changing; giving up");
    });
  }

  /**
   * One statement moves `reserved` to `attempted` and, with a lease, checks
   * in the same statement that the job is still claimed by that lease. A
   * replay after it applied answers false, which only makes the caller send
   * nothing and leaves the effect `attempted` for a probe.
   */
  async markAttempted(
    threadKey: string,
    kind: string,
    key: string,
    lease?: Lease,
    saysWhenLeaving = false,
  ): Promise<boolean> {
    const fence = lease === undefined ? [] : fenceParams(lease);
    if (fence === null) return false;
    const [thread, of, name, detail] = [1, 2, 3, 4].map((n) => `$${String(fence.length + n)}`);
    const held = lease === undefined ? "" : `AND EXISTS (SELECT 1 FROM job WHERE ${FENCE})`;
    const marked = await this.write(threadKey, "replay-safe", (tx) =>
      tx.query(
        `UPDATE effect SET state = 'attempted', detail = COALESCE(${detail}::jsonb, detail),
           updated_at = now()
         WHERE thread_key = ${thread} AND kind = ${of} AND key = ${name} AND state = 'reserved' ${held}`,
        [
          ...[...fence, threadKey, kind, key],
          saysWhenLeaving ? JSON.stringify({ [LEFT_FIELD]: false }) : null,
        ],
      ),
    );
    return marked.rowCount > 0;
  }

  async markLeaving(threadKey: string, kind: string, key: string, lease: Lease): Promise<boolean> {
    const fence = fenceParams(lease);
    if (fence === null) return false;
    const marked = await this.write(threadKey, "replay-safe", (tx) =>
      tx.query(
        `UPDATE effect SET detail = COALESCE(detail, '{}') || $7::jsonb
         WHERE thread_key = $4 AND kind = $5 AND key = $6 AND state = 'attempted'
           AND EXISTS (SELECT 1 FROM job WHERE ${FENCE})`,
        [...fence, threadKey, kind, key, JSON.stringify({ [LEFT_FIELD]: true })],
      ),
    );
    return marked.rowCount > 0;
  }

  async takeBackNeverLeft(
    threadKey: string,
    kind: string,
    key: string,
    lease: Lease,
  ): Promise<boolean> {
    const fence = fenceParams(lease);
    if (fence === null) return false;
    const result = await this.write(threadKey, "replay-safe", (tx) =>
      tx.query(
        `DELETE FROM effect WHERE thread_key = $4 AND kind = $5 AND key = $6
           AND state = 'attempted' AND detail->'${LEFT_FIELD}' = 'false'
           AND EXISTS (SELECT 1 FROM job WHERE ${FENCE})`,
        [...fence, threadKey, kind, key],
      ),
    );
    return result.rowCount > 0;
  }

  async confirm(threadKey: string, kind: string, key: string, detail?: JsonObject): Promise<void> {
    await this.write(threadKey, "replay-safe", (tx) =>
      tx.query(
        `INSERT INTO effect (thread_key, kind, key, state, detail)
         VALUES ($1, $2, $3, 'confirmed', $4::jsonb)
         ON CONFLICT (thread_key, kind, key) DO UPDATE
           SET state = 'confirmed', detail = COALESCE(EXCLUDED.detail, effect.detail),
               updated_at = now()`,
        [threadKey, kind, key, detail === undefined ? null : JSON.stringify(detail)],
      ),
    );
  }

  async release(
    threadKey: string,
    kind: string,
    key: string,
    provenAbsent = false,
    lease?: Lease,
  ): Promise<boolean> {
    const fence = lease === undefined ? [] : fenceParams(lease);
    if (fence === null) return false;
    const at = fence.length;
    const held = lease === undefined ? "" : `AND EXISTS (SELECT 1 FROM job WHERE ${FENCE})`;
    const result = await this.write(threadKey, "replay-safe", (tx) =>
      tx.query(
        `DELETE FROM effect
         WHERE thread_key = $${String(at + 1)} AND kind = $${String(at + 2)} AND key = $${String(at + 3)}
           AND (state = 'reserved' OR ($${String(at + 4)}::boolean AND state = 'attempted'))
           ${held}`,
        [...fence, threadKey, kind, key, provenAbsent],
      ),
    );
    return result.rowCount > 0;
  }

  async clearHead(threadKey: string, kind: string, head: string): Promise<number> {
    const result = await this.write(threadKey, "replay-safe", (tx) =>
      tx.query(`DELETE FROM effect WHERE thread_key = $1 AND kind = $2 AND head = $3`, [
        threadKey,
        kind,
        head,
      ]),
    );
    return result.rowCount;
  }

  private write<T>(
    threadKey: string,
    safety: ReplaySafety,
    fn: (tx: Queryable, attempt: number) => Promise<T>,
  ): Promise<T> {
    return fencedWrite(this.db, this.fence, threadKey, safety, fn);
  }
}

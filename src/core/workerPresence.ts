import type { Queryable } from "./db.js";
import type { JobNeed, JsonValue, WorkerMode } from "./types.js";

/** What a worker process says about itself. */
export interface WorkerSelf {
  /** Unique per process start; see `makeWorkerId`. */
  readonly workerId: string;
  readonly instanceId: string;
  readonly host: string;
  readonly mode: WorkerMode;
  /** What it offers. It claims only the kinds of jobs whose needs are covered. */
  readonly capabilities: ReadonlySet<JobNeed>;
  readonly version: string;
  /** Hashes of the settings that all workers of the instance must share. Absent: it did not say. */
  readonly settings?: JsonValue;
}

/** One worker process as stored. All times are the database's. */
export interface WorkerPresence extends WorkerSelf {
  readonly startedAt: Date;
  readonly lastSeenAt: Date;
  /** When the process stopped cleanly. Null while it lives, or when it died without a word. */
  readonly endedAt: Date | null;
  /** True for a process that did not end and was seen within {@link PRESENCE_ALIVE_MS}. */
  readonly alive: boolean;
}

/**
 * How long after its last sign a worker still counts as alive: a few missed
 * renewals, so that a slow database does not make a healthy worker look dead.
 */
export const PRESENCE_ALIVE_MS = 5 * 60_000;

/** Where worker processes sign in. */
export interface WorkerPresenceStore {
  /**
   * Signs the process in, or renews its sign of life. The first call also
   * removes rows that say nothing any more.
   */
  announce(self: WorkerSelf): Promise<void>;
  /** Signs the process out at a clean stop. */
  leave(self: WorkerSelf): Promise<void>;
  /** Every stored process, the newest first. */
  list(): Promise<WorkerPresence[]>;
}

/** Processes that are gone and still kept, per instance, host, mode and capabilities. Two show how often runs come. */
const KEEP_PER_HOST = 2;
/** The same over all hosts: where every run gets a new host name, the limit above bounds nothing. */
const KEEP_PER_KIND = 50;
/** After this any process that is gone is forgotten: longer than a monthly schedule. */
const FORGET_AFTER = "35 days";

interface Row {
  readonly worker_id: string;
  readonly instance_id: string;
  readonly host: string;
  readonly mode: string;
  readonly capabilities: readonly string[];
  readonly version: string;
  readonly settings: JsonValue | null;
  readonly started_at: Date;
  readonly last_seen_at: Date;
  readonly ended_at: Date | null;
  readonly alive: boolean;
}

const isMode = (mode: string): mode is WorkerMode =>
  mode === "loop" || mode === "once" || mode === "drain";
const isNeed = (need: string): need is JobNeed => need === "agent" || need === "workspace";

/** The row as a presence; null for one a newer version wrote in a way this one does not know. */
function presenceOf(row: Row): WorkerPresence | null {
  if (!isMode(row.mode)) return null;
  return {
    ...{ workerId: row.worker_id, instanceId: row.instance_id, host: row.host, mode: row.mode },
    ...{ capabilities: new Set(row.capabilities.filter(isNeed)), version: row.version },
    ...(row.settings === null ? {} : { settings: row.settings }),
    ...{ startedAt: row.started_at, lastSeenAt: row.last_seen_at, endedAt: row.ended_at },
    alive: row.alive,
  };
}

/**
 * {@link WorkerPresenceStore} over `worker_presence`.
 *
 * Invariants:
 * - Every time is the database's, so hosts with different clocks agree on who
 *   is alive.
 * - A row is a sign of life and nothing else. It holds no job and no
 *   lease, and losing it loses no work: the next renewal writes it again.
 * - The table is bounded. Every process that starts removes what is gone
 *   beyond the last two per instance, host, mode and capabilities, beyond 50
 *   per instance, mode and capabilities, and after 35 days.
 */
export class PgWorkerPresenceStore implements WorkerPresenceStore {
  private swept = false;

  constructor(private readonly db: Queryable) {}

  async announce(self: WorkerSelf): Promise<void> {
    await this.db.query(
      `INSERT INTO worker_presence (worker_id, instance_id, host, mode, capabilities, version, settings)
       VALUES ($1, $2, $3, $4, $5::text[], $6, $7::jsonb)
       ON CONFLICT (worker_id) DO UPDATE SET last_seen_at = now(), ended_at = NULL`,
      [
        ...[self.workerId, self.instanceId, self.host, self.mode, needsOf(self), self.version],
        self.settings === undefined ? null : JSON.stringify(self.settings),
      ],
    );
    if (this.swept) return;
    await this.db.query(
      `DELETE FROM worker_presence AS p
       USING (SELECT worker_id,
                     row_number() OVER (PARTITION BY instance_id, host, mode, capabilities
                                        ORDER BY started_at DESC, worker_id) AS on_host,
                     row_number() OVER (PARTITION BY instance_id, mode, capabilities
                                        ORDER BY started_at DESC, worker_id) AS of_kind
              FROM worker_presence
              WHERE ended_at IS NOT NULL
                 OR last_seen_at <= now() - $1::double precision * interval '1 millisecond') AS gone
       WHERE p.worker_id = gone.worker_id
         AND (gone.on_host > $2 OR gone.of_kind > $3
              OR p.last_seen_at < now() - interval '${FORGET_AFTER}')`,
      [PRESENCE_ALIVE_MS, KEEP_PER_HOST, KEEP_PER_KIND],
    );
    this.swept = true;
  }

  async leave(self: WorkerSelf): Promise<void> {
    await this.db.query(
      "UPDATE worker_presence SET last_seen_at = now(), ended_at = now() WHERE worker_id = $1",
      [self.workerId],
    );
  }

  async list(): Promise<WorkerPresence[]> {
    const { rows } = await this.db.query<Row>(
      `SELECT worker_id, instance_id, host, mode, capabilities, version, settings,
              started_at, last_seen_at, ended_at,
              ended_at IS NULL
                AND last_seen_at > now() - $1::double precision * interval '1 millisecond' AS alive
       FROM worker_presence ORDER BY started_at DESC, worker_id`,
      [PRESENCE_ALIVE_MS],
    );
    return rows.map(presenceOf).filter((row): row is WorkerPresence => row !== null);
  }
}

/** The capabilities in one order, so that equal sets are equal in SQL. */
function needsOf(self: WorkerSelf): string[] {
  return [...self.capabilities].sort();
}

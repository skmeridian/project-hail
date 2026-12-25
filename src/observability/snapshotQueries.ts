/**
 * The database-derived part of observability: queue depth and age, the
 * oldest lease, parked threads, open breakers and ledger resources. These
 * are read from Postgres, not from process memory, so they are right with
 * any number of workers and for installations that scrape nothing.
 *
 * This file is pure: SQL text, parameters and row mappers. Running a query
 * is the caller's job (see `snapshot.ts`).
 *
 * NOTE: no migration exists in the repository yet. Table and column names
 * below follow the store contracts in `src/core/types` (snake_case of the
 * record fields) and must be checked against the real schema when it lands.
 */

/** Names of the tables the snapshot reads. Each must be a plain lowercase SQL identifier. */
export interface SnapshotTables {
  readonly job: string;
  readonly wait: string;
  readonly breaker: string;
  readonly resource: string;
}

/** The assumed table names. */
export const DEFAULT_SNAPSHOT_TABLES: SnapshotTables = {
  job: "job",
  wait: "wait",
  breaker: "breaker",
  resource: "resource",
};

/** One read-only query with its parameters and a mapper from driver rows to typed rows. */
export interface SnapshotQuery<Row> {
  /** Stable section name, used in logs and in the status output. */
  readonly section: SnapshotSection;
  readonly text: string;
  readonly values: readonly unknown[];
  /** Maps driver rows; a row of an unexpected shape is skipped, never guessed at. */
  map(rows: readonly unknown[]): Row[];
}

/** The sections of a snapshot, one per query. */
export type SnapshotSection = "queue" | "lease" | "parked" | "breakers" | "resources";

/** Queue state of one job kind. */
export interface QueueRow {
  readonly kind: string;
  readonly queued: number;
  readonly claimed: number;
  /** Age of the oldest queued job that is already due; null when none is due. */
  readonly oldestAgeSeconds: number | null;
}

/** The claimed job whose lease was proven alive least recently. */
export interface LeaseRow {
  /** Seconds since that heartbeat (or since the claim, before a first heartbeat); null when nothing is claimed. */
  readonly oldestAgeSeconds: number | null;
}

/** Threads parked for one reason. */
export interface ParkedRow {
  readonly reason: string;
  readonly threads: number;
}

/** Open breakers of one scope kind and reason. */
export interface BreakerRow {
  readonly scope: string;
  readonly reason: string;
  readonly open: number;
}

/** Unreleased ledger resources of one kind and state. */
export interface ResourceRow {
  readonly kind: string;
  readonly state: string;
  readonly resources: number;
}

const IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/u;

function record(row: unknown): Record<string, unknown> | null {
  return typeof row === "object" && row !== null ? (row as Record<string, unknown>) : null;
}

/** Postgres drivers return `bigint` and `numeric` as strings; this accepts both forms and nothing else. */
function count(value: unknown): number | null {
  const parsed =
    typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function age(value: unknown): number | null {
  const parsed = value === null || value === undefined ? null : count(value);
  return parsed === null ? null : Math.round(parsed * 1000) / 1000;
}

function text(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function mapRows<Row>(
  rows: readonly unknown[],
  one: (row: Record<string, unknown>) => Row | null,
): Row[] {
  const out: Row[] = [];
  for (const raw of rows) {
    const row = record(raw);
    const mapped = row === null ? null : one(row);
    if (mapped !== null) out.push(mapped);
  }
  return out;
}

/** Every snapshot query for a given moment. */
export interface SnapshotQueries {
  readonly queue: SnapshotQuery<QueueRow>;
  readonly lease: SnapshotQuery<LeaseRow>;
  readonly parked: SnapshotQuery<ParkedRow>;
  readonly breakers: SnapshotQuery<BreakerRow>;
  readonly resources: SnapshotQuery<ResourceRow>;
}

/**
 * Builds the snapshot queries.
 *
 * Invariants: every query is a single read-only `SELECT` with a bounded
 * result (grouped by an enumerated column); "now" is a parameter, so the
 * database clock and the host clock cannot disagree inside one snapshot;
 * table names are code-supplied identifiers checked here, and no value is
 * ever interpolated into the SQL text.
 *
 * @throws Error when a table name is not a plain lowercase identifier.
 */
export function snapshotQueries(
  now: Date,
  tables: SnapshotTables = DEFAULT_SNAPSHOT_TABLES,
): SnapshotQueries {
  for (const name of Object.values(tables) as string[]) {
    if (!IDENTIFIER.test(name)) throw new Error("snapshot table names must be plain identifiers");
  }
  const at = [now];
  return {
    queue: {
      section: "queue",
      text: [
        "SELECT kind,",
        "  count(*) FILTER (WHERE state = 'queued') AS queued,",
        "  count(*) FILTER (WHERE state = 'claimed') AS claimed,",
        "  extract(epoch FROM $1::timestamptz - min(available_at)",
        "    FILTER (WHERE state = 'queued' AND available_at <= $1::timestamptz)) AS oldest_age_seconds",
        `FROM ${tables.job}`,
        "WHERE state IN ('queued', 'claimed')",
        "GROUP BY kind",
        "ORDER BY kind",
      ].join("\n"),
      values: at,
      map: (rows) =>
        mapRows(rows, (row) => {
          const kind = text(row["kind"]);
          const queued = count(row["queued"]);
          const claimed = count(row["claimed"]);
          if (kind === null || queued === null || claimed === null) return null;
          return { kind, queued, claimed, oldestAgeSeconds: age(row["oldest_age_seconds"]) };
        }),
    },
    lease: {
      section: "lease",
      text: [
        "SELECT extract(epoch FROM $1::timestamptz - min(coalesce(heartbeat_at, claimed_at))) AS oldest_age_seconds",
        `FROM ${tables.job}`,
        "WHERE state = 'claimed'",
      ].join("\n"),
      values: at,
      map: (rows) => mapRows(rows, (row) => ({ oldestAgeSeconds: age(row["oldest_age_seconds"]) })),
    },
    parked: {
      section: "parked",
      text: [
        "SELECT reason, count(DISTINCT thread_key) AS threads",
        `FROM ${tables.wait}`,
        "GROUP BY reason",
        "ORDER BY reason",
      ].join("\n"),
      values: [],
      map: (rows) =>
        mapRows(rows, (row) => {
          const reason = text(row["reason"]);
          const threads = count(row["threads"]);
          return reason === null || threads === null ? null : { reason, threads };
        }),
    },
    breakers: {
      section: "breakers",
      text: [
        "SELECT scope, reason, count(*) AS open",
        `FROM ${tables.breaker}`,
        'WHERE "until" IS NULL OR "until" > $1::timestamptz',
        "GROUP BY scope, reason",
        "ORDER BY scope, reason",
      ].join("\n"),
      values: at,
      map: (rows) =>
        mapRows(rows, (row) => {
          const scope = text(row["scope"]);
          const reason = text(row["reason"]);
          const open = count(row["open"]);
          return scope === null || reason === null || open === null
            ? null
            : { scope, reason, open };
        }),
    },
    resources: {
      section: "resources",
      text: [
        "SELECT kind, state, count(*) AS resources",
        `FROM ${tables.resource}`,
        "WHERE state <> 'released'",
        "GROUP BY kind, state",
        "ORDER BY kind, state",
      ].join("\n"),
      values: [],
      map: (rows) =>
        mapRows(rows, (row) => {
          const kind = text(row["kind"]);
          const state = text(row["state"]);
          const resources = count(row["resources"]);
          return kind === null || state === null || resources === null
            ? null
            : { kind, state, resources };
        }),
    },
  };
}

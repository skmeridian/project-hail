import type { Logger } from "../core/types.js";
import type { MetricName } from "./catalogue.js";
import { snapshotQueries } from "./snapshotQueries.js";
import type {
  BreakerRow,
  ParkedRow,
  QueueRow,
  ResourceRow,
  SnapshotQuery,
  SnapshotSection,
  SnapshotTables,
} from "./snapshotQueries.js";
import type { GaugePoint, Metrics } from "./types.js";

/** Runs one read-only query. A thin adapter over the database driver; the fake in tests returns canned rows. */
export interface SnapshotQueryRunner {
  query(text: string, values: readonly unknown[]): Promise<readonly unknown[]>;
}

/**
 * The state of an installation at one moment. A section that could not be
 * read is `null` and listed in `unreadable`: an empty list means "nothing
 * there", never "could not look".
 */
export interface StatusSnapshot {
  readonly takenAt: Date;
  readonly queue: readonly QueueRow[] | null;
  /** Seconds since the least recent lease heartbeat; null when nothing is claimed or the section is unreadable. */
  readonly oldestLeaseAgeSeconds: number | null;
  readonly parked: readonly ParkedRow[] | null;
  readonly breakers: readonly BreakerRow[] | null;
  readonly resources: readonly ResourceRow[] | null;
  /** Free bytes on this host's work volume; null when not measured (for example on a host with no workspace). */
  readonly diskFreeBytes: number | null;
  readonly unreadable: readonly SnapshotSection[];
}

/** What reading a snapshot needs. */
export interface SnapshotDeps {
  readonly runner: SnapshotQueryRunner;
  readonly now: () => Date;
  readonly log?: Logger;
  readonly tables?: SnapshotTables;
  /** Measures free disk on this host. Omitted on hosts without a work root. */
  readonly diskFreeBytes?: () => Promise<number>;
}

async function run<Row>(
  deps: SnapshotDeps,
  query: SnapshotQuery<Row>,
  unreadable: SnapshotSection[],
): Promise<Row[] | null> {
  try {
    return query.map(await deps.runner.query(query.text, query.values));
  } catch (error) {
    unreadable.push(query.section);
    // Only the error type: a driver message can quote a connection string.
    deps.log?.event("snapshot.section.failed", {
      section: query.section,
      error_type: error instanceof Error ? error.name : typeof error,
    });
    return null;
  }
}

/**
 * Reads a snapshot with five small read-only queries. It never rejects: a
 * failing section is reported as unreadable and the rest are still read, so
 * `hail status` and a scrape keep working while one table is unavailable.
 */
export async function readSnapshot(deps: SnapshotDeps): Promise<StatusSnapshot> {
  const takenAt = deps.now();
  const queries = snapshotQueries(takenAt, deps.tables);
  const unreadable: SnapshotSection[] = [];
  const queue = await run(deps, queries.queue, unreadable);
  const lease = await run(deps, queries.lease, unreadable);
  const parked = await run(deps, queries.parked, unreadable);
  const breakers = await run(deps, queries.breakers, unreadable);
  const resources = await run(deps, queries.resources, unreadable);
  let diskFreeBytes: number | null = null;
  if (deps.diskFreeBytes !== undefined) {
    try {
      const free = await deps.diskFreeBytes();
      diskFreeBytes = Number.isFinite(free) && free >= 0 ? free : null;
    } catch {
      diskFreeBytes = null;
    }
  }
  return {
    takenAt,
    queue,
    oldestLeaseAgeSeconds: lease?.[0]?.oldestAgeSeconds ?? null,
    parked,
    breakers,
    resources,
    diskFreeBytes,
    unreadable,
  };
}

/** The gauges a snapshot determines, as full replacement sets per metric. */
export interface SnapshotGauges {
  readonly name: MetricName;
  readonly points: readonly GaugePoint[];
}

/**
 * Turns a snapshot into gauge values. Pure. An unreadable section produces
 * no entry, so its gauges keep their last values rather than dropping to a
 * misleading zero; a readable but empty section produces an empty set, which
 * removes series whose rows are gone.
 */
export function snapshotGauges(snapshot: StatusSnapshot): SnapshotGauges[] {
  const out: SnapshotGauges[] = [];
  if (snapshot.queue !== null) {
    out.push({
      name: "hail_queue_depth",
      points: snapshot.queue.flatMap((row) => [
        { labels: { kind: row.kind, state: "queued" }, value: row.queued },
        { labels: { kind: row.kind, state: "claimed" }, value: row.claimed },
      ]),
    });
    out.push({
      name: "hail_queue_oldest_age_seconds",
      points: snapshot.queue.map((row) => ({
        labels: { kind: row.kind },
        value: row.oldestAgeSeconds ?? 0,
      })),
    });
  }
  if (!snapshot.unreadable.includes("lease")) {
    out.push({
      name: "hail_queue_oldest_lease_age_seconds",
      points: [{ labels: {}, value: snapshot.oldestLeaseAgeSeconds ?? 0 }],
    });
  }
  if (snapshot.parked !== null) {
    out.push({
      name: "hail_parked_threads",
      points: snapshot.parked.map((row) => ({
        labels: { reason: row.reason },
        value: row.threads,
      })),
    });
  }
  if (snapshot.breakers !== null) {
    out.push({
      name: "hail_breakers_open",
      points: snapshot.breakers.map((row) => ({
        labels: { scope: row.scope, reason: row.reason },
        value: row.open,
      })),
    });
  }
  if (snapshot.resources !== null) {
    out.push({
      name: "hail_resources",
      points: snapshot.resources.map((row) => ({
        labels: { kind: row.kind, state: row.state },
        value: row.resources,
      })),
    });
  }
  if (snapshot.diskFreeBytes !== null) {
    out.push({
      name: "hail_disk_free_bytes",
      points: [{ labels: {}, value: snapshot.diskFreeBytes }],
    });
  }
  return out;
}

/** Writes a snapshot's gauges into a registry. Use it as the refresh step of a scrape or before a push. */
export function applySnapshot(metrics: Metrics<MetricName>, snapshot: StatusSnapshot): void {
  for (const gauge of snapshotGauges(snapshot)) metrics.replace(gauge.name, gauge.points);
}

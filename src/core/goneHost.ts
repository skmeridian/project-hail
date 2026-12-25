/**
 * Giving up a host by hand: an operator says that a machine is gone for good,
 * so that its rows in the resource ledger need not wait for the week after
 * which the janitor gives it up by itself.
 *
 * It exists for a volume that outlives its container. The container comes back
 * under another name, and what the old one left there is kept as another
 * host's. No code can tell that from a second machine on a shared volume that
 * is only silent; a person can.
 */
import { PgLeaseReader } from "./leasesPg.js";
import { HOSTLESS_KINDS, ownerKey } from "./resources.js";
import type { ResourceRecord } from "./resources.js";
import { PgResourceStore } from "./resourcesPg.js";
import type { Queryable } from "./resourcesPg.js";
import { workerIdPrefix } from "./worker.js";

/** What the database knows about whether a host still lives. */
export interface HostSigns {
  /** Jobs that are claimed by a worker of that host, however silent it is. */
  readonly claimedJobs: number;
  /** Agent runs on that host that have not ended. */
  readonly openRuns: number;
  /** Its last cleaning pass, job, agent run or change of the ledger. Null: none is known. */
  readonly lastSeenAt: Date | null;
  /** The database's clock when the signs were read. No host's clock decides, because hosts disagree. */
  readonly now: Date;
}

/** Why a host is not given up, for a person; null when it may be. Pure. */
export function whyNotGone(
  signs: HostSigns,
  names: { readonly host: string; readonly gone: string },
  /** How long it must have been silent: `hostSilentMs`. */
  silentMs: number,
): string | null {
  const { host, gone } = names;
  if (gone === host) return `${gone} is this host`;
  if (signs.claimedJobs > 0) {
    return `${gone} still holds ${String(signs.claimedJobs)} claimed jobs; a worker or \`hail tick\` takes them back once they were silent for jobs.lease`;
  }
  if (signs.openRuns > 0) {
    return `${gone} still has ${String(signs.openRuns)} agent runs that have not ended; a cleaning pass ends them once they were silent for jobs.lease`;
  }
  // A time ahead of the database's clock counts as just now.
  if (signs.lastSeenAt !== null && signs.now.getTime() - signs.lastSeenAt.getTime() < silentMs) {
    return `${gone} gave a sign of life at ${signs.lastSeenAt.toISOString()}; it must have been silent for ${String(Math.ceil(silentMs / 60_000))} minutes (cleanup.orphan_grace and half an hour)`;
  }
  return null;
}

async function readSigns(db: Queryable, gone: string): Promise<HostSigns> {
  const found = await db.query(
    `SELECT (SELECT count(*)::int FROM job
              WHERE state = 'claimed' AND starts_with(claimed_by, $2)) AS jobs,
            (SELECT count(*)::int FROM agent_run
              WHERE host = $1 AND finished_at IS NULL) AS runs,
            GREATEST(
              (SELECT last_seen_at FROM resource_host WHERE host = $1),
              (SELECT max(heartbeat_at) FROM job WHERE starts_with(claimed_by, $2)),
              (SELECT max(heartbeat_at) FROM agent_run WHERE host = $1),
              (SELECT max(heartbeat_at) FROM worker_generation WHERE host = $1),
              (SELECT max(GREATEST(updated_at, last_used_at)) FROM resource
                WHERE host = $1 AND state <> 'released')
            ) AS seen,
            clock_timestamp() AS now`,
    [gone, workerIdPrefix(gone)],
  );
  const row: Record<string, unknown> = found.rows[0] ?? {};
  const { jobs, runs, seen, now } = row;
  if (typeof jobs !== "number" || typeof runs !== "number" || !(now instanceof Date)) {
    throw new TypeError("the signs of life of a host could not be read");
  }
  const lastSeenAt = seen instanceof Date ? seen : null;
  return { claimedJobs: jobs, openRuns: runs, lastSeenAt, now };
}

/** What {@link forgetHost} did, or would do. */
export type GoneHostResult =
  | { readonly kind: "refused"; readonly why: string }
  | {
      readonly kind: "forgotten";
      readonly lastSeenAt: Date | null;
      readonly rows: readonly ResourceRecord[];
      /** Rows that stay, because a job or run that lives elsewhere uses them. */
      readonly kept: readonly ResourceRecord[];
    };

/**
 * Forgets what the ledger names on the host `gone`. Run it in one transaction.
 *
 * Invariants:
 * - Nothing on any disk is touched. What lay on a shared volume is an
 *   untracked leftover from now on, with every rule that holds for one.
 * - Refused for this host itself, and while anything says that the other one
 *   lives ({@link whyNotGone}).
 * - A row whose owner or holder is alive stays, and so does what does not
 *   belong to a host at all (a branch), which any host can release.
 */
export async function forgetHost(
  db: Queryable,
  names: { readonly host: string; readonly gone: string },
  options: { readonly silentMs: number; readonly dryRun: boolean },
): Promise<GoneHostResult> {
  const signs = await readSigns(db, names.gone);
  const why = whyNotGone(signs, names, options.silentMs);
  if (why !== null) return { kind: "refused", why };
  const store = new PgResourceStore(db, () => signs.now);
  const all = (await store.list({ host: names.gone })).filter(
    (row) => !HOSTLESS_KINDS.has(row.kind),
  );
  const users = all.flatMap((row) => (row.holder === null ? [row.owner] : [row.owner, row.holder]));
  const live = new Set((await new PgLeaseReader(db).liveOwners(users)).map(ownerKey));
  const inUse = (row: ResourceRecord): boolean =>
    live.has(ownerKey(row.owner)) || (row.holder !== null && live.has(ownerKey(row.holder)));
  const rows = all.filter((row) => !inUse(row));
  if (!options.dryRun) for (const { id } of rows) await store.forget(id, "host-gone");
  return { kind: "forgotten", lastSeenAt: signs.lastSeenAt, rows, kept: all.filter(inUse) };
}

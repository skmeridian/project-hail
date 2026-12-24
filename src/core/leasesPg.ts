/**
 * Reads owner leases from Postgres for the janitor: a job is alive while it
 * is claimed, an agent run while it has not finished.
 */
import type { LeaseReader } from "./janitorRun.js";
import type { OwnerRef } from "./resources.js";
import type { Queryable } from "./resourcesPg.js";

function column(row: unknown, name: string): string | null {
  if (typeof row !== "object" || row === null) return null;
  const value = (row as Record<string, unknown>)[name];
  return typeof value === "string" || typeof value === "number" ? String(value) : null;
}

/**
 * {@link LeaseReader} over the `job` and `agent_run` tables.
 *
 * A job owner with a `lease` is alive only while the job is claimed AND its
 * attempt counter still equals that lease: the same job claimed again is a
 * different owner, so a crashed attempt's leftovers are not kept alive by the
 * retry. Any query failure (including a missing table) is thrown, which the
 * janitor reads as "cannot tell" and treats every leased owner as alive.
 */
export class PgLeaseReader implements LeaseReader {
  constructor(private readonly db: Queryable) {}

  async liveOwners(owners: readonly OwnerRef[]): Promise<readonly OwnerRef[]> {
    const ids = (kind: OwnerRef["kind"]): string[] => [
      ...new Set(owners.filter((owner) => owner.kind === kind).map((owner) => owner.id)),
    ];
    const jobIds = ids("job");
    const runIds = ids("run");
    const attempts = new Map<string, string | null>();
    if (jobIds.length > 0) {
      const result = await this.db.query(
        `SELECT id::text AS id, attempts FROM job
         WHERE state = 'claimed' AND id::text = ANY($1::text[])`,
        [jobIds],
      );
      for (const row of result.rows) {
        const id = column(row, "id");
        if (id !== null) attempts.set(id, column(row, "attempts"));
      }
    }
    const runs = new Set<string>();
    if (runIds.length > 0) {
      const result = await this.db.query(
        `SELECT id::text AS id FROM agent_run
         WHERE state IN ('starting', 'running') AND id::text = ANY($1::text[])`,
        [runIds],
      );
      for (const row of result.rows) {
        const id = column(row, "id");
        if (id !== null) runs.add(id);
      }
    }
    return owners.filter((owner) => {
      if (owner.kind === "run") return runs.has(owner.id);
      if (owner.kind !== "job" || !attempts.has(owner.id)) return false;
      return owner.lease === undefined || attempts.get(owner.id) === owner.lease;
    });
  }
}

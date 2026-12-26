/**
 * Reads owner leases from Postgres for the janitor: a job is alive while it
 * is claimed or an agent run it started is, an agent run while it has not
 * finished.
 */
import type { ClaimReader } from "./orphanProcesses.js";
import type { OwnerRef } from "./resources.js";
import { ownerKey } from "./resources.js";
import type { Queryable } from "./resourcesPg.js";

function column(row: unknown, name: string): string | null {
  if (typeof row !== "object" || row === null) return null;
  const value = (row as Record<string, unknown>)[name];
  return typeof value === "string" || typeof value === "number" ? String(value) : null;
}

/**
 * {@link ClaimReader} over the `job` and `agent_run` tables.
 *
 * A job owner with a `lease` is alive only while the job is claimed AND its
 * attempt counter still equals that lease: the same job claimed again is a
 * different owner, so a crashed attempt's leftovers are not kept alive by the
 * retry.
 *
 * A job is also alive, for every attempt, while a run it started has not
 * finished: the checkout belongs to the job and the process that writes in it
 * to the run, and a worker that lost its claim may still be stopping its
 * agent. A run row does not say which attempt started it, so an earlier
 * attempt's leftovers wait too. A run whose host is gone is ended first
 * (`LostRunMarker`), so this keeps nothing for ever.
 *
 * Any query failure (including a missing table) is thrown, which the
 * janitor reads as "cannot tell" and treats every leased owner as alive.
 */
export class PgLeaseReader implements ClaimReader {
  constructor(private readonly db: Queryable) {}

  async workersOf(owners: readonly OwnerRef[]): Promise<ReadonlyMap<string, string>> {
    const ids = (kind: OwnerRef["kind"]): string[] =>
      owners.filter((owner) => owner.kind === kind).map((owner) => owner.id);
    // A run belongs to the claim it was started under. A later claim of the same job is another worker's.
    const result = await this.db.query(
      `SELECT 'job' AS kind, id::text AS id, attempts, claimed_by FROM job
         WHERE state = 'claimed' AND id::text = ANY($1::text[])
       UNION ALL
       SELECT 'run', r.id::text, j.attempts, j.claimed_by
         FROM agent_run r JOIN job j ON j.id::text = r.job_id
         WHERE r.finished_at IS NULL AND r.id::text = ANY($2::text[])
           AND j.state = 'claimed' AND j.claimed_at <= r.started_at`,
      [ids("job"), ids("run")],
    );
    const workers = new Map<string, string>();
    for (const owner of owners) {
      const claim = result.rows.find(
        (row) =>
          column(row, "kind") === owner.kind &&
          column(row, "id") === owner.id &&
          (owner.kind === "run" ||
            owner.lease === undefined ||
            column(row, "attempts") === owner.lease),
      );
      const worker = column(claim, "claimed_by");
      if (worker !== null) workers.set(ownerKey(owner), worker);
    }
    return workers;
  }

  async liveOwners(owners: readonly OwnerRef[]): Promise<readonly OwnerRef[]> {
    const ids = (kind: OwnerRef["kind"]): string[] => [
      ...new Set(owners.filter((owner) => owner.kind === kind).map((owner) => owner.id)),
    ];
    const jobIds = ids("job");
    const runIds = ids("run");
    const attempts = new Map<string, string | null>();
    const running = new Set<string>();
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
      const started = await this.db.query(
        `SELECT DISTINCT job_id AS id FROM agent_run
         WHERE state IN ('starting', 'running') AND job_id = ANY($1::text[])`,
        [jobIds],
      );
      for (const row of started.rows) {
        const id = column(row, "id");
        if (id !== null) running.add(id);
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
      if (owner.kind !== "job") return false;
      if (running.has(owner.id)) return true;
      if (!attempts.has(owner.id)) return false;
      return owner.lease === undefined || attempts.get(owner.id) === owner.lease;
    });
  }
}

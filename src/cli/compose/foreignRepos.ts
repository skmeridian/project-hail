import type { HailConfig } from "../../config/types.js";
import type { Queryable } from "../../core/db.js";
import { repoIdOfLease } from "../../core/ownership.js";
import { repoKeyIn } from "../../core/repoNames.js";
import type { RepoRef } from "../../forge/types.js";
import { claimKeyOf } from "./host.js";
import { servedRepos } from "./startChecks.js";

/** A lease that is in force. */
interface LeaseInForce {
  readonly repoId: string;
  readonly instanceId: string;
}

/** A name a repository has now, with the id the code host gave it. */
interface KnownName {
  readonly forge: string;
  readonly repoId: string;
  readonly repo: string;
}

/** What {@link foreignRepos} decides from. */
export interface ForeignReposInput {
  readonly config: HailConfig;
  readonly instanceId: string;
  /** The lease key of a repository this instance serves; null while its id is unknown. */
  readonly leaseKeyOf: (repo: RepoRef) => string | null;
}

/**
 * The repositories whose jobs this instance must leave in the queue, as jobs
 * name them. Pure.
 *
 * - One it serves, unless its lease names this instance.
 * - One that is routed to another instance (`routing.owned_repos`).
 * - One it does not list or has switched off, while another instance holds
 *   it. Without that its jobs are still claimed, and end as ignored, because
 *   nobody will ever do that work.
 */
export function foreignRepos(
  input: ForeignReposInput,
  leases: readonly LeaseInForce[],
  names: readonly KnownName[],
): string[] {
  const { config, instanceId, leaseKeyOf } = input;
  const mine = new Set(
    leases.filter((lease) => lease.instanceId === instanceId).map((lease) => lease.repoId),
  );
  const others = new Set(
    leases
      .filter((lease) => lease.instanceId !== instanceId)
      .map((lease) => repoIdOfLease(lease.repoId)),
  );
  const served = new Set(servedRepos(config));
  const foreign = new Set<string>();
  const held = new Set<string>();
  for (const [slug, repo] of Object.entries(config.repos)) {
    const key = claimKeyOf(config, slug, repo.forge);
    if (served.has(slug)) {
      const lease = leaseKeyOf({ forgeId: repo.forge, slug });
      if (lease !== null && mine.has(lease)) held.add(key);
      else foreign.add(key);
    } else if (!repo.owned) {
      foreign.add(key);
    }
  }
  for (const { forge, repoId, repo } of names) {
    const key = repoKeyIn(forge, repo);
    // An id is unique on one code host only, so it never overrules the lease of a served one.
    if (others.has(repoId) && !held.has(key)) foreign.add(key);
  }
  return [...foreign].sort();
}

/**
 * Reads {@link foreignRepos} afresh on every call: a lease can be lost or
 * taken at any time. It only spares the queue a claim that must be handed
 * back; the worker still asks for the lease before a job runs.
 */
export function foreignReposReader(
  db: Queryable,
  input: ForeignReposInput,
): () => Promise<string[]> {
  return async () => {
    const { rows } = await db.query<{ repo_id: string; instance_id: string }>(
      "SELECT repo_id, instance_id FROM repo_ownership WHERE expires_at > clock_timestamp()",
    );
    const leases = rows.map((row) => ({ repoId: row.repo_id, instanceId: row.instance_id }));
    const others = leases.filter(({ instanceId }) => instanceId !== input.instanceId);
    if (others.length === 0) return foreignRepos(input, leases, []);
    const names = await db.query<{ forge: string; repo_id: string; repo: string }>(
      "SELECT forge, repo_id, repo FROM repo_name WHERE held AND repo_id = ANY($1::text[])",
      [others.map(({ repoId }) => repoIdOfLease(repoId))],
    );
    return foreignRepos(
      input,
      leases,
      names.rows.map(({ forge, repo_id, repo }) => ({ forge, repoId: repo_id, repo })),
    );
  };
}

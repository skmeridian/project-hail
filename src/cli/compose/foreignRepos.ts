import type { HailConfig } from "../../config/types.js";
import type { Queryable } from "../../core/db.js";
import { repoIdOfLease, repoOwnershipId } from "../../core/ownership.js";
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
  /** The address of a code host, as lease keys start with it; null for one this instance does not know. */
  readonly instanceOf: (forgeId: string) => string | null;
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
 *
 * Two code hosts can use the same id, so a name is compared with a lease by
 * host and id. Only for a host this instance does not know the id alone decides.
 */
export function foreignRepos(
  input: ForeignReposInput,
  leases: readonly LeaseInForce[],
  names: readonly KnownName[],
): string[] {
  const { config, instanceId, leaseKeyOf, instanceOf } = input;
  const mine = new Set(
    leases.filter((lease) => lease.instanceId === instanceId).map((lease) => lease.repoId),
  );
  const others = leases.filter((lease) => lease.instanceId !== instanceId);
  const heldElsewhere = ({ forge, repoId }: KnownName): boolean => {
    const host = instanceOf(forge === "" ? config.default_forge : forge);
    const lease = host === null ? null : repoOwnershipId(host, { id: repoId });
    return others.some((other) =>
      lease === null ? repoIdOfLease(other.repoId) === repoId : other.repoId === lease,
    );
  };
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
  for (const name of names) {
    const key = repoKeyIn(name.forge, name.repo);
    if (heldElsewhere(name) && !held.has(key)) foreign.add(key);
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

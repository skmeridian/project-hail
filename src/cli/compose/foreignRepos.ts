import type { HailConfig } from "../../config/types.js";
import type { Queryable } from "../../core/db.js";
import { repoIdOfLease, repoOwnershipId } from "../../core/ownership.js";
import { sharedWithOther } from "../../core/ownershipPg.js";
import { listRepoAgreements } from "../../core/repoAgreements.js";
import { repoKeyIn } from "../../core/repoNames.js";
import type { RepoRef } from "../../forge/types.js";
import { claimKeyOf } from "./host.js";
import { servedRepos } from "./startChecks.js";

/** A lease in force, or one that ended a moment ago. */
interface Lease {
  readonly repoId: string;
  /** This instance holds it now. */
  readonly mine: boolean;
  /** Another instance, or another worker of this one, looks after the repository. */
  readonly elsewhere: boolean;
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
  /** The lease key of a repository this instance serves; null while its id is unknown. */
  readonly leaseKeyOf: (repo: RepoRef) => string | null;
  /** The address of a code host, as lease keys start with it; null for one this instance does not know. */
  readonly instanceOf: (forgeId: string) => string | null;
  /** True once the configuration file gave up a repository this worker started to serve. */
  readonly gaveUp: (repo: RepoRef) => boolean;
}

/**
 * The repositories whose jobs this instance must leave in the queue, as jobs
 * name them. Pure.
 *
 * - One it serves, unless its lease names this instance.
 * - One that is routed to another instance (`routing.owned_repos`).
 * - One this worker does not list, has switched off or gave up, while another
 *   instance or another worker of its own looks after it. Without that its
 *   jobs are still claimed, and end as ignored, because nobody will ever do
 *   that work.
 *
 * Two code hosts can use the same id, so a name is compared with a lease by
 * host and id. Only for a host this instance does not know the id alone decides.
 */
export function foreignRepos(
  input: ForeignReposInput,
  leases: readonly Lease[],
  names: readonly KnownName[],
): string[] {
  const { config, leaseKeyOf, instanceOf, gaveUp } = input;
  const mine = new Set(leases.filter((lease) => lease.mine).map((lease) => lease.repoId));
  const others = leases.filter((lease) => lease.elsewhere);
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
    if (served.has(slug) && !gaveUp({ forgeId: repo.forge, slug })) {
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

/** Who asks {@link foreignReposReader}. */
export interface ForeignReposReaderInput extends ForeignReposInput {
  readonly instanceId: string;
  readonly workerId: string;
  /** The length of a lease: how long one that ended still counts, so that a restart loses no jobs. */
  readonly ttlMs: number;
}

/**
 * Reads {@link foreignRepos} afresh on every call: a lease can be lost or
 * taken at any time. It spares the queue a claim that must be handed back;
 * the worker asks again before a job runs.
 */
export function foreignReposReader(
  db: Queryable,
  input: ForeignReposReaderInput,
): () => Promise<string[]> {
  const { config, instanceId, workerId, ttlMs, leaseKeyOf, gaveUp } = input;
  return async () => {
    const { rows } = await db.query<{ repo_id: string; mine: boolean; elsewhere: boolean }>(
      `SELECT repo_id, instance_id = $1 AND expires_at > now() AS mine,
              instance_id <> $1 OR expires_at <= now() OR ${sharedWithOther("$2::text")} AS elsewhere
         FROM repo_ownership
        WHERE expires_at > now() - $3::double precision * interval '1 millisecond'`,
      [instanceId, workerId, ttlMs],
    );
    const leases = rows.map(({ repo_id: repoId, ...of }) => ({ repoId, ...of }));
    const here = new Set(
      servedRepos(config).flatMap((slug) => {
        const repo = { slug, forgeId: config.repos[slug]?.forge ?? config.default_forge };
        return gaveUp(repo) ? [] : [leaseKeyOf(repo)];
      }),
    );
    const others = leases.filter(({ repoId, elsewhere }) => elsewhere && !here.has(repoId));
    if (others.length === 0) return foreignRepos(input, leases, []);
    const names = await db.query<{ forge: string; repo_id: string; repo: string }>(
      "SELECT forge, repo_id, repo FROM repo_name WHERE held AND repo_id = ANY($1::text[])",
      [others.map(({ repoId }) => repoIdOfLease(repoId))],
    );
    // Every worker notes the names it serves, also before the first pull request there is known.
    const agreed = (await listRepoAgreements(db)).map(({ name, agreed: lease }) => {
      const at = name.indexOf(":");
      const forge = name.slice(0, at);
      return {
        forge: forge === config.default_forge ? "" : forge,
        ...{ repoId: repoIdOfLease(lease), repo: name.slice(at + 1) },
      };
    });
    return foreignRepos(input, leases, [
      ...names.rows.map(({ forge, repo_id, repo }) => ({ forge, repoId: repo_id, repo })),
      ...agreed,
    ]);
  };
}

import { configFor } from "../../config/resolve.js";
import type { HailConfig } from "../../config/types.js";
import type { Queryable } from "../../core/db.js";
import { repoIdOfLease } from "../../core/ownership.js";
import type { Logger } from "../../core/types.js";
import { prRefFromThreadKey } from "../../forge/types.js";
import { SHADOW_EFFECT_FLAG } from "../../forge/writeGuard.js";
import { MERGE_EFFECT } from "../../pipeline/handlers/mergeIo.js";
import { servedRepos } from "./startChecks.js";

/** Pull requests of one repository that may still sit in a merge queue with nobody to take them out. */
export interface LeftBehind {
  readonly repo: string;
  readonly prs: readonly number[];
}

/** A merge-queue entry Hail's records still follow. */
export interface FollowedEntry {
  readonly threadKey: string;
  /** The code host's immutable repository id, where it is known. */
  readonly repoId: string | null;
}

/**
 * The followed entries of repositories that this configuration has switched
 * off or no longer lists, by repository. Pure.
 *
 * A repository that is routed to another instance is that instance's work,
 * and so is one whose lease another instance holds (`heldElsewhere`: the
 * lease keys in force).
 */
export function leftBehind(
  config: HailConfig,
  followed: readonly FollowedEntry[],
  heldElsewhere: readonly string[],
): LeftBehind[] {
  const heldIds = new Set(heldElsewhere.map(repoIdOfLease));
  const found = new Map<string, Set<number>>();
  for (const { threadKey, repoId } of followed) {
    const pr = prRefFromThreadKey(threadKey, config.default_forge);
    if (pr === null) continue;
    const { slug, forgeId } = pr.repo;
    const listed = configFor(config, slug);
    const mine = listed?.forge === forgeId ? listed : undefined;
    if (mine !== undefined && (mine.mode !== "off" || !mine.owned)) continue;
    if (repoId !== null && heldIds.has(repoId)) continue;
    found.set(slug, (found.get(slug) ?? new Set()).add(pr.number));
  }
  return [...found]
    .map(([repo, prs]) => ({ repo, prs: [...prs].sort((a, b) => a - b) }))
    .sort((a, b) => (a.repo < b.repo ? -1 : 1));
}

/**
 * Warns once per repository about pull requests that Hail put into a merge
 * queue before the repository was switched off or removed from the
 * configuration. Hail gave the repository up and may write nothing there, so
 * a person must take them out. The repositories in `told` are left out.
 *
 * Invariant: reads the database and writes one log line for each; nothing is
 * sent to a code host. A failed read is logged and does not stop the worker.
 *
 * @returns the repositories with such entries, or null when they could not be read.
 */
export async function warnLeftBehind(
  db: Queryable,
  config: HailConfig,
  instanceId: string,
  log: Logger,
  told: ReadonlySet<string> = new Set(),
): Promise<ReadonlySet<string> | null> {
  try {
    const { rows } = await db.query<{ thread_key: string; repo_id: string | null }>(
      `SELECT DISTINCT e.thread_key, t.repo_id
       FROM effect e LEFT JOIN thread t USING (thread_key)
       WHERE e.kind = $1 AND e.state = 'confirmed'
         AND e.detail->>'mode' = 'queue' AND e.detail->>'state' = 'requested'
         AND (e.detail->>$2) IS DISTINCT FROM 'true'`,
      [MERGE_EFFECT, SHADOW_EFFECT_FLAG],
    );
    if (rows.length === 0) return new Set();
    const leases = await db.query<{ repo_id: string }>(
      "SELECT repo_id FROM repo_ownership WHERE expires_at > now() AND instance_id <> $1",
      [instanceId],
    );
    const followed = rows.map((row) => ({ threadKey: row.thread_key, repoId: row.repo_id }));
    const held = leases.rows.map((row) => row.repo_id);
    const found = leftBehind(config, followed, held);
    for (const { repo, prs } of found) {
      if (told.has(repo)) continue;
      log.event("merge.queue_left_behind.warn", {
        repo,
        prs: prs.join(", "),
        todo:
          "Hail put these pull requests into the merge queue and no longer serves the repository. " +
          "A person must take them out of the queue, or they can still merge. " +
          "Next time set mode: shadow first, and mode: off when the entries are gone.",
      });
    }
    return new Set(found.map(({ repo }) => repo));
  } catch (error) {
    log.event("merge.queue_left_behind.unreadable", {
      error: error instanceof Error ? error.name : "unknown",
    });
    return null;
  }
}

/**
 * {@link warnLeftBehind} for a worker whose configuration file may change:
 * called with the configuration at start, and then with what the file says
 * whenever somebody asked. It looks at start and again when a repository is
 * no longer served, and names a repository once, until it was served again.
 */
export function leftBehindWatch(
  db: Queryable,
  instanceId: string,
  log: Logger,
): (now: HailConfig) => Promise<void> {
  let served: readonly string[] | undefined;
  let told: ReadonlySet<string> = new Set();
  return async (now) => {
    const before = served;
    served = servedRepos(now);
    const again = new Set(served.map((slug) => slug.toLowerCase()));
    told = new Set([...told].filter((slug) => !again.has(slug.toLowerCase())));
    if (before?.every((slug) => served?.includes(slug)) === true) return;
    const found = await warnLeftBehind(db, now, instanceId, log, told);
    // Not read: the next call looks again.
    if (found === null) served = before;
    else told = found;
  };
}

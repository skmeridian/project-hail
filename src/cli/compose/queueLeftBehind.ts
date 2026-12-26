import { configFor } from "../../config/resolve.js";
import type { HailConfig } from "../../config/types.js";
import type { Queryable } from "../../core/db.js";
import { wakeQueueLooks } from "../../core/killSwitch.js";
import { repoIdOfLease } from "../../core/ownership.js";
import { sharedWithOther } from "../../core/ownershipPg.js";
import type { Logger } from "../../core/types.js";
import { prRefFromThreadKey } from "../../forge/types.js";
import { SHADOW_EFFECT_FLAG } from "../../forge/writeGuard.js";
import { MERGE_EFFECT } from "../../pipeline/handlers/mergeIo.js";
import { servedRepos } from "./startChecks.js";

/** Pull requests of one repository that may still sit in a merge queue with nobody to take them out. */
export interface LeftBehind {
  readonly repo: string;
  readonly forgeId: string;
  readonly prs: readonly number[];
  readonly threadKeys: readonly string[];
}

/** A merge-queue entry Hail's records still follow. */
export interface FollowedEntry {
  readonly threadKey: string;
  /** The code host's immutable repository id, where it is known. */
  readonly repoId: string | null;
  /** False when no job looks at the entry any more, so nothing would take it out. */
  readonly looked?: boolean;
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
  const found = new Map<string, { forgeId: string; slug: string; prs: Map<number, string> }>();
  for (const { threadKey, repoId } of followed) {
    const pr = prRefFromThreadKey(threadKey, config.default_forge);
    if (pr === null) continue;
    const { slug, forgeId } = pr.repo;
    const listed = configFor(config, slug);
    const mine = listed?.forge === forgeId ? listed : undefined;
    if (mine !== undefined && (mine.mode !== "off" || !mine.owned)) continue;
    if (repoId !== null && heldIds.has(repoId)) continue;
    const key = `${forgeId} ${slug}`;
    const one = found.get(key) ?? { forgeId, slug, prs: new Map<number, string>() };
    one.prs.set(pr.number, threadKey);
    found.set(key, one);
  }
  return [...found.values()]
    .map(({ forgeId, slug, prs }) => ({
      ...{ repo: slug, forgeId },
      prs: [...prs.keys()].sort((a, b) => a - b),
      threadKeys: [...prs.values()],
    }))
    .sort((a, b) => (a.repo < b.repo ? -1 : 1));
}

/** The merge-queue entries on Hail's records in these states of the merge. */
export async function followedEntries(
  db: Queryable,
  states: readonly ("confirmed" | "attempted")[],
): Promise<FollowedEntry[]> {
  const { rows } = await db.query<{
    thread_key: string;
    repo_id: string | null;
    looked: boolean;
  }>(
    `SELECT DISTINCT e.thread_key, t.repo_id, EXISTS (
       SELECT 1 FROM job j WHERE j.thread_key = e.thread_key
         AND j.kind = 'run.merge' AND j.state IN ('queued', 'claimed')) AS looked
     FROM effect e LEFT JOIN thread t USING (thread_key)
     WHERE e.kind = $1 AND e.state = ANY($3)
       AND (e.state = 'attempted'
            OR (e.detail->>'mode' = 'queue' AND e.detail->>'state' = 'requested'))
       AND (e.detail->>$2) IS DISTINCT FROM 'true'`,
    [MERGE_EFFECT, SHADOW_EFFECT_FLAG, [...states]],
  );
  return rows.map(({ thread_key: threadKey, repo_id: repoId, looked }) => {
    return { threadKey, repoId, looked };
  });
}

/**
 * Says once per repository which pull requests Hail put into a merge queue
 * before the repository was switched off or removed from the configuration.
 * The repositories in `told` are left out.
 *
 * - One of `serving`, which this worker started to serve, or whose lease it
 *   took to end it: the looks at its entries are made due now, and they take
 *   the entries out (ADR 0012).
 *   An entry that no job looks at any more counts like one of the last kind.
 * - One that another instance holds, or another worker of this one: that one follows them.
 * - Any other: nobody has a part in it, so a person must take them out.
 *
 * Invariant: one log line for each, and nothing is sent to a code host from
 * here. A failure is logged and does not stop the worker.
 *
 * @returns the repositories with such entries, or null when they could not be read.
 */
export async function warnLeftBehind(
  db: Queryable,
  config: HailConfig,
  instanceId: string,
  log: Logger,
  {
    told = new Set(),
    serving = [],
    workerId = "",
  }: {
    readonly told?: ReadonlySet<string>;
    readonly serving?: readonly string[];
    /** This process, whose own share in a lease does not count. */
    readonly workerId?: string;
  } = {},
): Promise<ReadonlySet<string> | null> {
  try {
    const followed = await followedEntries(db, ["confirmed"]);
    if (followed.length === 0) return new Set();
    const leases = await db.query<{ repo_id: string }>(
      `SELECT repo_id FROM repo_ownership
       WHERE expires_at > now() AND (instance_id <> $1 OR ${sharedWithOther("$2::text")})`,
      [instanceId, workerId],
    );
    const held = leases.rows.map((row) => row.repo_id);
    const found = leftBehind(config, followed, held);
    const all = leftBehind(config, followed, []);
    const free = new Set(found.map(({ repo }) => repo));
    for (const { repo, prs } of all) {
      if (told.has(repo) || free.has(repo)) continue;
      log.event("merge.queue_left_elsewhere", {
        repo,
        prs: prs.join(", "),
        todo:
          "Another worker or instance serves the repository and follows these merge-queue entries. " +
          "If none is to serve it, change the configuration file of each one.",
      });
    }
    const ours = new Set(serving.map((slug) => slug.toLowerCase()));
    for (const { repo, prs, threadKeys } of found) {
      if (told.has(repo)) continue;
      let left: readonly number[] = prs;
      if (ours.has(repo.toLowerCase())) {
        const of = (looked: boolean): LeftBehind | undefined =>
          leftBehind(
            config,
            followed.filter((one) => (one.looked !== false) === looked),
            held,
          ).find((one) => one.repo === repo);
        const leaving = of(true);
        if (leaving !== undefined) {
          log.event("merge.queue_leaving", { repo, prs: leaving.prs.join(", ") });
          await wakeQueueLooks(db, threadKeys);
        }
        left = of(false)?.prs ?? [];
        if (left.length === 0) continue;
      }
      log.event("merge.queue_left_behind.warn", {
        repo,
        prs: left.join(", "),
        todo:
          "Hail put these pull requests into the merge queue and no longer serves the repository. " +
          "A person must take them out of the queue, or they can still merge. " +
          "Next time switch the repository off while a worker runs, and restart it when they are gone.",
      });
    }
    return new Set(all.map(({ repo }) => repo));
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
 * What it served at start it can still take out of the queue, and so it can
 * with `ending`: what it took over at start to end it.
 */
export function leftBehindWatch(
  db: Queryable,
  instanceId: string,
  log: Logger,
  ending: () => readonly string[] = () => [],
  workerId = "",
): (now: HailConfig) => Promise<void> {
  let atStart: readonly string[] | undefined;
  let served: readonly string[] | undefined;
  let told: ReadonlySet<string> = new Set();
  return async (now) => {
    const before = served;
    served = servedRepos(now);
    atStart ??= served;
    const again = new Set(served.map((slug) => slug.toLowerCase()));
    told = new Set([...told].filter((slug) => !again.has(slug.toLowerCase())));
    if (before?.every((slug) => served?.includes(slug)) === true) return;
    const serving = [...atStart, ...ending()];
    const found = await warnLeftBehind(db, now, instanceId, log, { told, serving, workerId });
    // Not read: the next call looks again.
    if (found === null) served = before;
    else told = found;
  };
}

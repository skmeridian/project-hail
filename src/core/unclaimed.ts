/**
 * Why a worker with a free place claims nothing although jobs are due.
 * Without this a queue that stands still looks the same as an empty one.
 */
import type { Db } from "./db.js";
import { claimLane } from "./types.js";
import type { ClaimLimits, Clock, DueJobs, JobKind, Logger } from "./types.js";

/**
 * Due, busy, running and paused jobs by repository and kind. Counts only; it takes
 * no lock and changes nothing, so claims are not held up by it.
 */
const DUE_JOBS_SQL = `
  WITH claimed AS (
    SELECT repo_key, kind, thread_key FROM job WHERE state = 'claimed'
  ),
  due AS (
    SELECT q.repo_key, q.kind, count(*) FILTER (WHERE q.ready)::int AS due,
           count(c.thread_key) FILTER (WHERE q.ready)::int AS busy,
           count(*) FILTER (WHERE NOT q.ready)::int AS agents_paused,
           min(q.available_at) FILTER (WHERE q.ready AND c.thread_key IS NULL) AS since
    FROM (SELECT *, available_at <= now() AS ready FROM job WHERE state = 'queued') q
    LEFT JOIN claimed c ON c.thread_key = q.thread_key
    WHERE q.kind = ANY($1::text[]) AND (q.ready OR q.wait_reason = 'runners-paused')
    GROUP BY q.repo_key, q.kind
  ),
  running AS (
    SELECT repo_key, kind, count(*)::int AS running FROM claimed GROUP BY repo_key, kind
  )
  SELECT repo_key, kind, COALESCE(due, 0) AS due, COALESCE(busy, 0) AS busy,
         COALESCE(running, 0) AS running, COALESCE(agents_paused, 0) AS agents_paused,
         COALESCE(extract(epoch FROM now() - since), 0)::float8 AS waited_seconds
  FROM due FULL JOIN running USING (repo_key, kind)`;

interface DueRow extends Record<string, unknown> {
  readonly repo_key: string;
  readonly kind: JobKind;
  readonly due: number;
  readonly busy: number;
  readonly running: number;
  readonly agents_paused: number;
  readonly waited_seconds: number;
}

/** The Postgres side of `JobStore.dueJobs`. */
export async function readDueJobs(
  db: Pick<Db, "query">,
  kinds: readonly JobKind[],
): Promise<DueJobs[]> {
  const { rows } = await db.query<DueRow>(DUE_JOBS_SQL, [[...kinds]]);
  return rows.map(({ repo_key, kind, due, busy, running, agents_paused, waited_seconds }) => ({
    ...{ repo: repo_key, kind, due, busy, running },
    ...{ agentsPaused: agents_paused, waitedSeconds: waited_seconds },
  }));
}

/** Why a worker leaves heavy kinds in the queue: its own places are taken, memory is short, a cap of zero, or other settings that wait for a restart. */
export type HeavyClosed = "worker_limit" | "memory" | "worker_paused" | "site_changed";

/** What kept the worker itself from claiming some kinds at this look. */
export interface ClaimLook {
  /** Kinds the host cannot take now, for example because the disk is full. */
  readonly excluded: readonly JobKind[];
  readonly heavyClosed: HeavyClosed | null;
  /** The worker's cap for all jobs is zero. */
  readonly paused: boolean;
  /** The worker ends after this look, so there is no later one to speak at. */
  readonly last: boolean;
}

/** What the last claim was made under, for every kind alike. */
export interface ClaimRules {
  readonly limits: ClaimLimits | null;
  /** Repositories another instance serves. */
  readonly excludeRepos: readonly string[];
}

/** How many jobs each reason holds back. A job counts under every reason that applies to it. */
export interface HeldJobs {
  readonly overall_limit: number;
  readonly repository_limit: number;
  /** Another instance serves the repository, or nobody holds it at the moment. */
  readonly not_owned: number;
  /** Put back because the agents, the repository or everything is paused; due again later. */
  readonly agents_paused: number;
  readonly memory: number;
  readonly worker_paused: number;
  readonly excluded: number;
  /** The worker's own heavy places are taken. Ordinary, so not worth a line alone. */
  readonly worker_limit: number;
  /** The worker ends soon to start again with other settings. */
  readonly site_changed: number;
  /** Another job of the same pull request runs. Ordinary as well. */
  readonly pull_request_busy: number;
  /** Nothing held these back when the counts were read. Seen again and again it points to a fault. */
  readonly unexplained: number;
}

/** The reasons, the repositories at their limit or not owned, and the longest wait of a job that is held back. */
export interface Unclaimed {
  readonly held: HeldJobs;
  readonly due: number;
  readonly repositories: readonly string[];
  readonly waitedSeconds: number;
}

/** Sorts the due jobs by what holds them back. Pure. */
export function whyUnclaimed(
  jobs: readonly DueJobs[],
  look: Omit<ClaimLook, "last">,
  { limits, excludeRepos }: ClaimRules,
): Unclaimed {
  const running = (lane: string, repo?: string): number =>
    jobs
      .filter((row) => claimLane(row.kind) === lane && (repo === undefined || row.repo === repo))
      .reduce((sum, row) => sum + row.running, 0);
  const allHeavy = running("heavy");
  const held = {
    ...{ overall_limit: 0, repository_limit: 0, not_owned: 0, agents_paused: 0 },
    ...{ memory: 0, worker_paused: 0, excluded: 0 },
    ...{ worker_limit: 0, site_changed: 0, pull_request_busy: 0, unexplained: 0 },
  };
  const named = new Set<string>();
  let due = 0;
  let waitedSeconds = 0;
  for (const row of jobs) {
    due += row.due;
    held.pull_request_busy += row.busy;
    held.agents_paused += row.agentsPaused;
    const free = row.due - row.busy;
    if (free <= 0) continue;
    waitedSeconds = Math.max(waitedSeconds, row.waitedSeconds);
    const lane = claimLane(row.kind);
    const reasons = new Set<keyof HeldJobs>();
    if (look.paused) reasons.add("worker_paused");
    if (excludeRepos.includes(row.repo)) {
      reasons.add("not_owned");
      named.add(row.repo);
    }
    if (look.excluded.includes(row.kind)) reasons.add("excluded");
    if (lane === "heavy" && look.heavyClosed !== null) reasons.add(look.heavyClosed);
    if (limits !== null && lane !== "short") {
      if (lane === "heavy" && allHeavy >= limits.heavyTotal) reasons.add("overall_limit");
      const cap = (limits.perRepo[row.repo] ?? limits.defaultRepo)[lane];
      if (running(lane, row.repo) >= cap) {
        reasons.add("repository_limit");
        named.add(row.repo);
      }
    }
    if (reasons.size === 0) reasons.add("unexplained");
    for (const reason of reasons) held[reason] += free;
  }
  return { held, due, repositories: [...named].sort(), waitedSeconds };
}

/** The shortest time between two looks, and between the first line and the second. */
const LOOK_EVERY_MS = 60_000;
/** The longest time between two lines while jobs stay held back. */
const REPEAT_AT_MOST_MS = 6 * 60 * 60_000;
/** Once a look found nothing held back, a job held this long after the last one is news again. */
const FORGET_AFTER_MS = 15 * 60_000;
/** The most repositories one line names. */
const NAMED_AT_MOST = 5;
/** The reasons worth a line. A full worker and a busy pull request are the ordinary course of things. */
const TOLD: readonly (keyof HeldJobs)[] = [
  "overall_limit",
  "repository_limit",
  "not_owned",
  "agents_paused",
  "memory",
  "worker_paused",
  "site_changed",
  "excluded",
  "unexplained",
];

/** What {@link createUnclaimedLog} needs. */
export interface UnclaimedLogDeps {
  /** The counts, for the kinds this worker can run. */
  readonly dueJobs: () => Promise<readonly DueJobs[]>;
  readonly rules: () => ClaimRules;
  readonly clock: Pick<Clock, "now">;
  readonly log: Logger;
}

/**
 * Builds what the claim loop calls when it had a free place and got no job.
 * It writes `worker.claim.waiting` when jobs wait and something holds them
 * back.
 *
 * Invariants:
 * - An empty queue, and one whose jobs only wait for a running job of their
 *   own pull request or for a place on this worker, give no line.
 * - The counts are read at most once a minute, and the line repeats at
 *   growing intervals, six hours apart at most. A reason not named yet is
 *   told at once.
 * - Only the spacing is kept in memory. Losing it repeats a line early, so a
 *   worker that is started for one job can write one line per start.
 */
export function createUnclaimedLog(deps: UnclaimedLogDeps): (look: ClaimLook) => Promise<void> {
  let lookAt = 0;
  let repeat = { at: 0, afterMs: LOOK_EVERY_MS };
  let heldAt = 0;
  let clear = false;
  let unexplainedBefore = false;
  const told = new Set<keyof HeldJobs>();
  return async (look) => {
    const now = deps.clock.now().getTime();
    if (!look.last && now < lookAt) return;
    lookAt = now + LOOK_EVERY_MS;
    const found = whyUnclaimed(await deps.dueJobs(), look, deps.rules());
    const { held } = found;
    // A job may have become free between the claim and this read, so one look proves nothing.
    const reasons = TOLD.filter(
      (reason) => held[reason] > 0 && (reason !== "unexplained" || unexplainedBefore),
    );
    unexplainedBefore = held.unexplained > 0;
    if (reasons.length === 0) {
      clear = true;
      return;
    }
    if (clear && now - heldAt >= FORGET_AFTER_MS) {
      told.clear();
      repeat = { at: 0, afterMs: LOOK_EVERY_MS };
    }
    heldAt = now;
    clear = false;
    if (now < repeat.at && reasons.every((reason) => told.has(reason))) return;
    for (const reason of reasons) told.add(reason);
    deps.log.event("worker.claim.waiting", {
      ...{ due: found.due, reasons, ...held },
      repositories: found.repositories.slice(0, NAMED_AT_MOST),
      waited_seconds: Math.round(found.waitedSeconds),
    });
    repeat = {
      at: now + repeat.afterMs,
      afterMs: Math.min(repeat.afterMs * 2, REPEAT_AT_MOST_MS),
    };
  };
}

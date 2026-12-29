/** Finds issues to look at by reading the host's list. The net under the webhooks, and the way in without them. */
import type { Db } from "../../core/db.js";
import type { JobStore, Logger, TickTask } from "../../core/types.js";
import { isHostError, RateLimited } from "../../forge/types.js";
import type { IssueSource, IssueSummary, RepoRef } from "../../forge/types.js";
import { buildLookJob } from "../handlers/buildLook.js";

/** What is stored about one issue: its row, if there is one, and its looks. */
export interface IssuePollRow {
  readonly issue: number;
  /** Null: the issue has no row. */
  readonly state: string | null;
  /** The issue this one is a part of, or null. */
  readonly parentIssue: number | null;
  /** When the row asks to be looked at again, or null. */
  readonly nextTryAt: Date | null;
  /** When the newest look that ended well had begun, or null. */
  readonly lastLook: Date | null;
  /** When the newest look that failed for good had begun, or null. */
  readonly lastFailed: Date | null;
  /** A look is queued or running. */
  readonly active: boolean;
}

export interface IssuePollInput {
  /** Open issues with the build label. */
  readonly listed: readonly Pick<IssueSummary, "number" | "updatedAt">[];
  /** Whether every one of them was listed. */
  readonly complete: boolean;
  readonly rows: readonly IssuePollRow[];
  readonly now: Date;
  readonly limit: number;
}

/** How far the host's clock and the database's may be apart. */
const CLOCK_MARGIN_MS = 60_000;
/** The pace where nothing tells of a change, and after a look that failed. */
const SLOW_MS = 30 * 60_000;

/** The step after the build owns these, and an ended one is looked at only when the host tells of a change. */
const PUBLISHING: ReadonlySet<string> = new Set(["building", "opening", "open"]);
const ENDED: ReadonlySet<string> = new Set(["done", "stopped"]);

/**
 * Which issues to look at. Pure.
 *
 * - A change is compared with the START of the last look: what is written while
 *   a look runs may not have been read by it. The look that wrote a comment
 *   therefore causes one more, which writes nothing and began after the
 *   comment, so it ends there.
 * - A listed issue without a row is asked for at the slow pace, too. A look in
 *   shadow mode stores nothing, and who may set a label can change: neither
 *   changes the issue. The same holds for a part, which carries no label.
 * - After a look that failed for good the issue waits, whatever it needs.
 * - An issue that is missing from the list has lost its label, was closed or is
 *   gone. That follows only from a complete list. The look finds out which. One that
 *   can only wait keeps the time that it set.
 * - Those that waited longest come first, so a limit starves nobody.
 */
export function decideIssuePoll(input: IssuePollInput): readonly number[] {
  const rows = new Map(input.rows.map((row) => [row.issue, row]));
  const listed = new Set(input.listed.map(({ number }) => number));
  const due = new Map<number, number>();
  const ask = (issue: number, row: IssuePollRow | undefined): void => {
    due.set(issue, row?.lastLook?.getTime() ?? 0);
  };
  const past = (at: Date | null): boolean =>
    at === null || input.now.getTime() - at.getTime() >= SLOW_MS;
  const healed = ({ lastLook, lastFailed }: IssuePollRow): boolean =>
    lastLook !== null && lastFailed !== null && lastLook > lastFailed;
  const free = (row: IssuePollRow | undefined): boolean =>
    row === undefined ||
    (!row.active && !PUBLISHING.has(row.state ?? "") && (past(row.lastFailed) || healed(row)));
  for (const { number, updatedAt } of input.listed) {
    const row = rows.get(number);
    if (!free(row)) continue;
    const looked = row?.lastLook ?? null;
    const updated = Date.parse(updatedAt ?? "");
    const changed = looked === null || updated > looked.getTime() - CLOCK_MARGIN_MS;
    // Without the time of the change only the slow pace is left.
    const slow = (row?.state ?? null) === null || Number.isNaN(updated);
    if (changed || (slow && past(looked))) ask(number, row);
  }
  for (const row of input.rows) {
    if (row.state === null || ENDED.has(row.state) || !free(row) || listed.has(row.issue)) continue;
    const waits = row.nextTryAt !== null && row.nextTryAt > input.now;
    const due = row.parentIssue === null ? input.complete && !waits : false;
    if (due || (past(row.lastLook) && (input.complete || row.parentIssue !== null)))
      ask(row.issue, row);
  }
  return [...due]
    .sort(([a, before], [b, after]) => before - after || a - b)
    .map(([issue]) => issue)
    .slice(0, input.limit);
}

const PAGE = 100;
const MOST_PAGES = 50;

/** All pages, bounded. A list that was cut short, or has an entry nobody could read, is not complete. */
export async function readIssueList(
  source: IssueSource,
  repo: RepoRef,
  label: string,
): Promise<{
  readonly issues: readonly IssueSummary[];
  readonly complete: boolean;
  readonly unreadable: number;
}> {
  const issues: IssueSummary[] = [];
  let cursor: string | undefined;
  let unreadable = 0;
  for (let page = 0; page < MOST_PAGES; page += 1) {
    const query = { label, limit: PAGE, ...(cursor === undefined ? {} : { cursor }) };
    const result = await source.listOpen(repo, query);
    issues.push(...result.issues);
    unreadable += result.unreadable;
    if (!result.next.known) return { issues, complete: false, unreadable };
    if (result.next.value === null) return { issues, complete: unreadable === 0, unreadable };
    cursor = result.next.value;
  }
  return { issues, complete: false, unreadable };
}

/** The rows of one repository, and what is known about the looks at them and at `listed`. */
export async function issuePollRows(
  db: Pick<Db, "query">,
  forge: string,
  repoId: string,
  listed: readonly number[],
): Promise<IssuePollRow[]> {
  const { rows } = await db.query<{
    issue: number;
    state: string | null;
    parent_issue: number | null;
    next_try_at: Date | null;
    last_look: Date | null;
    last_failed: Date | null;
    active: boolean;
  }>(
    `SELECT n.issue, i.state, i.parent_issue, i.next_try_at, seen.last_look, seen.last_failed,
            COALESCE(seen.active, false) AS active
       FROM (SELECT issue FROM build_item WHERE forge = $1 AND repo_id = $2
             UNION SELECT unnest($3::int[])) n
       LEFT JOIN build_item i ON i.forge = $1 AND i.repo_id = $2 AND i.issue = n.issue
      CROSS JOIN LATERAL (
            SELECT max(j.claimed_at) FILTER (WHERE j.state = 'done') AS last_look,
                   max(j.claimed_at) FILTER (WHERE j.state = 'failed') AS last_failed,
                   bool_or(j.state IN ('queued', 'claimed')) AS active
              FROM job j
             WHERE j.kind = 'run.build-look'
               AND j.thread_key = 'issue:' || $1 || '@' || $2 || '#' || n.issue::text) seen
      ORDER BY n.issue`,
    [forge, repoId, [...listed]],
  );
  return rows.map((row) => ({
    ...{ issue: row.issue, state: row.state, parentIssue: row.parent_issue, active: row.active },
    ...{ nextTryAt: row.next_try_at, lastLook: row.last_look, lastFailed: row.last_failed },
  }));
}

export const ISSUE_POLL_TASK_ID = "build.issue-poll";

export interface IssuePollDeps {
  /** One code host. A rate limit is about all of its repositories. */
  readonly forgeId: string;
  readonly repos: readonly { readonly ref: RepoRef; readonly label: string }[];
  stableId(repo: RepoRef): Promise<string | null>;
  readonly source: IssueSource;
  rows(repoId: string, listed: readonly number[]): Promise<readonly IssuePollRow[]>;
  readonly jobs: Pick<JobStore, "ingest">;
  readonly defaultForgeId: string;
}

/** Most looks one run asks for in one repository. The rest follows at the next run. */
const MOST_LOOKS = 50;

/**
 * Asks for a look at each issue that changed on one code host.
 *
 * Invariant: idempotent and without a state of its own. At most one look of an
 * issue is queued, and the look reads everything fresh and decides. It ingests
 * like a poll and needs no ownership lease; the job checks that.
 */
export function createIssuePollTask(deps: IssuePollDeps): TickTask {
  const { forgeId, defaultForgeId } = deps;
  const pollOne = async (
    ref: RepoRef,
    label: string,
    { now, log }: { readonly now: Date; readonly log: Logger },
  ): Promise<number> => {
    const repoId = await deps.stableId(ref);
    if (repoId === null || repoId === "") throw new Error("the repository has no immutable id");
    const { issues: listed, complete, unreadable } = await readIssueList(deps.source, ref, label);
    if (unreadable > 0)
      log.event("poll.issues.unreadable", { repo: ref.slug, forge: forgeId, count: unreadable });
    const rows = await deps.rows(
      repoId,
      listed.map(({ number }) => number),
    );
    const due = decideIssuePoll({ listed, complete, rows, now, limit: MOST_LOOKS });
    for (const issue of due) {
      const job = buildLookJob(ref, repoId, issue, defaultForgeId);
      const local = `tick:${job.dedupeKey}:${encodeURIComponent(now.toISOString())}`;
      await deps.jobs.ingest(
        {
          deliveryId: forgeId === defaultForgeId ? local : `${forgeId}:${local}`,
          ...{ forgeId, event: "tick", action: ISSUE_POLL_TASK_ID, repo: ref.slug, payload: {} },
        },
        [job],
      );
    }
    return due.length;
  };
  return {
    id: `${ISSUE_POLL_TASK_ID}:${forgeId}`,
    needs: [],
    run: async ({ clock, signal, log }) => {
      let queued = 0;
      let failed = 0;
      const { repos } = deps;
      // Another one is first each time, so a rate limit does not always meet the same ones.
      const first = Math.floor(clock.now().getTime() / 60_000) % Math.max(1, repos.length);
      for (const { ref, label } of [...repos.slice(first), ...repos.slice(0, first)]) {
        if (signal.aborted) break;
        const fields = { repo: ref.slug, forge: forgeId };
        try {
          queued += await pollOne(ref, label, { now: clock.now(), log });
        } catch (error) {
          if (error instanceof RateLimited) {
            log.event("poll.rate-limited", { ...fields, until: error.resetAt });
            break;
          }
          failed += 1;
          // The error kind only: a message could carry text from the forge.
          log.event("poll.repo.failed", {
            ...fields,
            error: isHostError(error) ? error.kind : "error",
          });
        }
      }
      return { summary: `${String(queued)} look(s) at an issue`, counts: { queued, failed } };
    },
  };
}

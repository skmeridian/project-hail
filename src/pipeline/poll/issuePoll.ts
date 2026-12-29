import type { IssueSummary } from "../../forge/types/issueSource.js";
import type { Db } from "../../core/db.js";
import type { JobStore, TickTask } from "../../core/types.js";
import { RateLimited } from "../../forge/types.js";
import type { IssuePage, IssueSource } from "../../forge/types/issueSource.js";
import type { RepoRef } from "../../forge/types.js";
import { buildLookJob } from "../handlers/buildLook.js";

export interface IssuePollRow {
  readonly issue: number;
  readonly state: string;
  readonly lastLook: Date | null;
  readonly active: boolean;
}

export interface IssuePollDecisionInput {
  readonly listed: readonly IssueSummary[];
  readonly rows: readonly IssuePollRow[];
  readonly listComplete: boolean;
  readonly now: Date;
  readonly marginMs?: number;
  readonly limit?: number;
}

/** Pure issue poll decision. An incomplete list can add work but can never stop a row. */
export function decideIssuePoll(input: IssuePollDecisionInput): readonly number[] {
  const margin = input.marginMs ?? 5 * 60_000;
  const limit = input.limit ?? 50;
  const rows = new Map(input.rows.map((row) => [row.issue, row]));
  const due = new Set<number>();
  for (const issue of input.listed) {
    const row = rows.get(issue.number);
    if (row?.active === true) continue;
    const updated = issue.updatedAt === undefined ? Number.NaN : Date.parse(issue.updatedAt);
    const looked = row?.lastLook?.getTime() ?? Number.NaN;
    if (
      row === undefined ||
      Number.isNaN(updated) ||
      Number.isNaN(looked) ||
      updated > looked + margin
    ) {
      due.add(issue.number);
    }
  }
  if (input.listComplete) {
    for (const row of input.rows) {
      if (row.active || ["building", "opening", "open", "done", "stopped"].includes(row.state))
        continue;
      if (!input.listed.some((issue) => issue.number === row.issue)) due.add(row.issue);
    }
  }
  return [...due].sort((left, right) => left - right).slice(0, limit);
}

export interface IssuePollRepo {
  readonly ref: RepoRef;
  readonly label: string;
}

export interface IssuePollDeps {
  readonly id?: string;
  readonly repos: readonly IssuePollRepo[];
  readonly stableId: (repo: RepoRef) => Promise<string | null>;
  readonly source: (repo: RepoRef) => IssueSource;
  readonly db: Pick<Db, "query">;
  readonly jobs: Pick<JobStore, "ingest">;
  readonly defaultForgeId: string;
}

/** Reads all bounded pages for one repository; a cut off list remains unread. */
export async function readIssueList(
  source: IssueSource,
  repo: RepoRef,
  label: string,
): Promise<{ issues: IssueSummary[]; complete: boolean }> {
  const issues: IssueSummary[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 50; page += 1) {
    const result: IssuePage = await source.listOpen(repo, {
      label,
      limit: 100,
      ...(cursor === undefined ? {} : { cursor }),
    });
    issues.push(...result.issues);
    if (!result.next.known) return { issues, complete: false };
    if (result.next.value === null) return { issues, complete: true };
    cursor = result.next.value;
  }
  return { issues, complete: false };
}

export async function issuePollRows(
  db: Pick<Db, "query">,
  forge: string,
  repoId: string,
): Promise<IssuePollRow[]> {
  const { rows } = await db.query<{
    issue: number;
    state: string;
    last_look: Date | null;
    active: boolean;
  }>(
    `SELECT i.issue, i.state,
            (SELECT max(j.finished_at) FROM job j WHERE j.kind = 'run.build-look'
              AND j.thread_key = 'issue:' || i.forge || '@' || i.repo_id || '#' || i.issue::text) AS last_look,
            EXISTS (SELECT 1 FROM job j WHERE j.kind = 'run.build-look'
              AND j.thread_key = 'issue:' || i.forge || '@' || i.repo_id || '#' || i.issue::text
              AND j.state IN ('queued', 'claimed')) AS active
       FROM build_item i WHERE i.forge = $1 AND i.repo_id = $2 ORDER BY i.issue`,
    [forge, repoId],
  );
  return rows.map(({ issue, state, last_look, active }) => ({
    issue,
    state,
    lastLook: last_look,
    active,
  }));
}

/** Independent polling task for build issues; it does not read or advance the PR poll cursor. */
export function createIssuePollTask(deps: IssuePollDeps): TickTask {
  return {
    id: deps.id ?? "build.issue-poll",
    needs: [],
    run: async ({ clock, signal }) => {
      let queued = 0;
      let failed = 0;
      const limitedForges = new Set<string>();
      const perRepo = Math.max(1, Math.floor(50 / Math.max(1, deps.repos.length)));
      const start =
        deps.repos.length === 0
          ? 0
          : Math.floor(clock.now().getTime() / (15 * 60_000)) % deps.repos.length;
      const repos = [...deps.repos.slice(start), ...deps.repos.slice(0, start)];
      for (const repo of repos) {
        if (signal.aborted || queued >= 50) break;
        if (limitedForges.has(repo.ref.forgeId)) continue;
        try {
          const repoId = await deps.stableId(repo.ref);
          if (repoId === null || repoId === "") continue;
          const listed = await readIssueList(
            deps.source(repo.ref),
            { ...repo.ref, id: repoId },
            repo.label,
          );
          const rows = await issuePollRows(deps.db, repo.ref.forgeId, repoId);
          const issues = decideIssuePoll({
            listed: listed.issues,
            listComplete: listed.complete,
            rows,
            now: clock.now(),
            limit: Math.min(perRepo, 50 - queued),
          });
          for (const issue of issues) {
            const job = buildLookJob(repo.ref, repoId, issue, deps.defaultForgeId);
            const id = `tick:${job.dedupeKey}:${encodeURIComponent(clock.now().toISOString())}`;
            await deps.jobs.ingest(
              {
                deliveryId:
                  repo.ref.forgeId === deps.defaultForgeId ? id : `${repo.ref.forgeId}:${id}`,
                forgeId: repo.ref.forgeId,
                event: "tick",
                action: "build.issue-poll",
                repo: repo.ref.slug,
                payload: {},
              },
              [job],
            );
            queued += 1;
          }
        } catch (error) {
          failed += 1;
          if (error instanceof RateLimited) limitedForges.add(repo.ref.forgeId);
        }
      }
      return { summary: `${String(queued)} issue look(s) queued`, counts: { queued, failed } };
    },
  };
}

import type { Queryable } from "./db.js";

export type WorkJob = "plan" | "build" | "review" | "fix" | "resolve" | "external" | "other";
export interface WorkRun {
  readonly job: WorkJob;
  readonly model: string | null;
  readonly effort: string | null;
  readonly startedAt: Date;
  readonly endedAt: Date | null;
  readonly ended: "running" | "done" | "failed" | "unknown";
  readonly tokens: number | null;
  readonly costUsd: number | null;
}
export interface WorkUsage {
  /** The newest {@link MOST_RUNS}, newest first. */
  readonly runs: readonly WorkRun[];
  readonly runCount: number;
  /** Of the runs that ended with figures. What is only set aside for a run is not in it. */
  readonly tokens: number;
  /** Of the runs whose cost is known. Null: of none. */
  readonly costUsd: number | null;
  /** How many ended runs have no known cost, so that nobody takes `costUsd` for all of it. */
  readonly unpriced: number;
}
export const MOST_RUNS = 10;

interface Row {
  readonly thread_key: string;
  readonly role: string;
  readonly model: string | null;
  readonly effort: string | null;
  readonly started_at: Date;
  readonly ended_at: Date | null;
  readonly agent_state: string | null;
  readonly failed: boolean;
  readonly tokens: string | null;
  readonly cost_usd: string | null;
  readonly all_tokens: string | null;
  readonly all_runs: string;
  readonly all_cost_usd: string | null;
  readonly all_unpriced: string;
}

/** A model or an effort, or null for a text that does not look like one. */
export const plainName = (value: string | null): string | null =>
  value !== null && /^[A-Za-z0-9.:/_-]{1,64}$/u.test(value) ? value : null;
const numberOf = (value: string | null): number | null => (value === null ? null : Number(value));
const JOBS: readonly WorkJob[] = ["plan", "build", "review", "fix", "resolve", "external"];
const jobOf = (role: string): WorkJob =>
  role === "external-reviewer" ? "external" : (JOBS.find((job) => job === role) ?? "other");

/** What `agent_run` says. A run without a row there is one of a service, or its row is past its retention. */
function endOf(state: string | null, failed: boolean): WorkRun["ended"] {
  if (state === "starting" || state === "running") return "running";
  if (state === "killed" || state === "lost") return "failed";
  if (state === "exited") return failed ? "failed" : "done";
  return "unknown";
}

/** The same query for the tables and for the views of the account that only reads. */
const READ = `
SELECT * FROM (
  SELECT u.thread_key, u.role, u.model, a.effort, u.started_at, a.finished_at AS ended_at,
         a.state AS agent_state, a.failure IS NOT NULL AS failed,
         CASE WHEN u.state = 'settled' THEN u.input_tokens + u.output_tokens END AS tokens,
         CASE WHEN u.state = 'settled' AND NOT u.estimated THEN u.cost_usd END AS cost_usd,
         row_number() OVER (PARTITION BY u.thread_key ORDER BY u.started_at DESC, u.run_id DESC) AS place,
         count(*) OVER whole AS all_runs,
         sum(u.input_tokens + u.output_tokens) FILTER (WHERE u.state = 'settled') OVER whole AS all_tokens,
         sum(u.cost_usd) FILTER (WHERE u.state = 'settled' AND NOT u.estimated) OVER whole AS all_cost_usd,
         count(*) FILTER (WHERE u.state <> 'reserved' AND (u.state <> 'settled' OR u.estimated OR u.cost_usd IS NULL))
           OVER whole AS all_unpriced
    FROM usage_ledger u LEFT JOIN agent_run a ON a.id = u.run_id
   WHERE u.thread_key = ANY ($1::text[])
  WINDOW whole AS (PARTITION BY u.thread_key)
) runs WHERE place <= $2 ORDER BY thread_key, place`;

/** The runs of these threads, and what all of them used. */
export async function readWorkRuns(
  tx: Queryable,
  threadKeys: readonly string[],
): Promise<ReadonlyMap<string, WorkUsage>> {
  const result = new Map<string, WorkUsage>();
  if (threadKeys.length === 0) return result;
  const { rows } = await tx.query<Row>(READ, [threadKeys, MOST_RUNS]);
  for (const row of rows) {
    const run: WorkRun = {
      job: jobOf(row.role),
      model: plainName(row.model),
      effort: plainName(row.effort),
      startedAt: row.started_at,
      endedAt: row.ended_at,
      ended: endOf(row.agent_state, row.failed),
      tokens: numberOf(row.tokens),
      costUsd: numberOf(row.cost_usd),
    };
    result.set(row.thread_key, {
      runs: [...(result.get(row.thread_key)?.runs ?? []), run],
      runCount: Number(row.all_runs),
      tokens: Number(row.all_tokens ?? 0),
      costUsd: numberOf(row.all_cost_usd),
      unpriced: Number(row.all_unpriced),
    });
  }
  return result;
}

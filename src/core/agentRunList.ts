import type { Db } from "./db.js";
import type { OpenToolCall } from "./types.js";

/** One agent run as an operator sees it. It holds nothing the agent wrote except a tool's name. */
export interface AgentRunEntry {
  readonly id: string;
  readonly threadKey: string;
  readonly role: string;
  readonly runner: string;
  readonly host: string;
  readonly startedAt: Date;
  /** The agent's last output, or null when none was recorded yet. */
  readonly lastActivityAt: Date | null;
  readonly finishedAt: Date | null;
  readonly tool: OpenToolCall | null;
  readonly idleLimitMs: number | null;
  readonly ended: string | null;
  readonly state: string;
  readonly failure: string | null;
  readonly logPath: string | null;
  /** False when a run without an end has no worker any more: it was killed, and the janitor will say so. */
  readonly supervised: boolean;
  /** The database's time of the read; every span is counted from it. */
  readonly readAt: Date;
}

/** Which runs to list. */
export interface AgentRunFilter {
  /** `owner/name#7`, `#7` or `7` for a pull request, or the start of a run's id. Omitted: all. */
  readonly of?: string;
  readonly limit: number;
}

interface Row {
  readonly id: string;
  readonly thread_key: string;
  readonly role: string;
  readonly runner: string;
  readonly host: string;
  readonly started_at: Date;
  readonly last_activity_at: Date | null;
  readonly finished_at: Date | null;
  readonly tool: string | null;
  readonly tool_since: Date | null;
  readonly idle_limit_ms: string | null;
  readonly ended: string | null;
  readonly state: string;
  readonly failure: string | null;
  readonly transcript_path: string | null;
  readonly supervised: boolean;
  readonly read_at: Date;
}

/** What a filter's text names; exactly one field is set. */
export interface RunTarget {
  readonly key?: string;
  readonly number?: string;
  readonly id?: string;
}

/**
 * How a filter's text is understood. Pure. A short number is a pull request,
 * never the start of an id; an id is given with at least eight characters.
 */
export function targetOf(text: string): RunTarget {
  const number = /^#?([1-9]\d{0,6})$/u.exec(text)?.[1];
  if (number !== undefined) return { number };
  return text.includes("#") ? { key: text } : { id: text };
}

/**
 * Agent runs, those still going first, then the latest. Reads only, in one
 * statement, on the database's clock.
 */
export async function listAgentRuns(
  db: Pick<Db, "query">,
  filter: AgentRunFilter,
): Promise<AgentRunEntry[]> {
  const target: RunTarget = filter.of === undefined ? {} : targetOf(filter.of);
  const { rows } = await db.query<Row>(
    `SELECT r.id, r.thread_key, r.role, r.runner, r.host, r.started_at, r.last_activity_at,
            r.finished_at, r.tool, r.tool_since, r.idle_limit_ms, r.ended, r.state, r.failure,
            r.transcript_path, now() AS read_at,
            EXISTS (SELECT 1 FROM job j WHERE j.id::text = r.job_id AND j.state = 'claimed'
                      AND j.claimed_at <= r.started_at) AS supervised
       FROM agent_run r
      WHERE ($1::text IS NULL OR lower(r.thread_key) = lower($1))
        AND ($2::text IS NULL OR split_part(split_part(r.thread_key, '#', 2), '@', 1) = $2)
        AND ($3::text IS NULL OR starts_with(r.id, lower($3)))
      ORDER BY (r.finished_at IS NULL) DESC, r.started_at DESC, r.id
      LIMIT $4`,
    [target.key ?? null, target.number ?? null, target.id ?? null, filter.limit],
  );
  return rows.map((row) => ({
    ...{ id: row.id, threadKey: row.thread_key, role: row.role, runner: row.runner },
    ...{ host: row.host, startedAt: row.started_at, lastActivityAt: row.last_activity_at },
    finishedAt: row.finished_at,
    tool:
      row.tool === null || row.tool_since === null
        ? null
        : { name: row.tool, since: row.tool_since },
    idleLimitMs: row.idle_limit_ms === null ? null : Number(row.idle_limit_ms),
    ...{ ended: row.ended, state: row.state, failure: row.failure },
    ...{ logPath: row.transcript_path, supervised: row.supervised, readAt: row.read_at },
  }));
}

import type { Queryable } from "./db.js";
import { RUNTIME_KEY_KILL_SWITCH } from "./killSwitch.js";

/** Hail's own names of the agent programs it knows. `other`: any other; `all`: everything is paused. */
export const PAUSED_PROGRAMS = [
  ...(["claude-code", "codex", "gemini", "opencode", "aider"] as const),
  ...(["other", "all"] as const),
] as const;
export type PausedProgram = (typeof PAUSED_PROGRAMS)[number];

export const PAUSE_REASONS = ["allowance", "sign-in", "outdated", "other"] as const;
export type PauseReason = (typeof PAUSE_REASONS)[number];

/** The jobs that do work. `event`: something that arrived from the code host, or upkeep. */
export const DUE_JOBS = [
  ...(["run.build-look", "run.internal-review", "run.external-review", "run.fixer"] as const),
  ...(["run.resolve-conflict", "run.update-branch", "run.merge", "run.notice"] as const),
  "event",
] as const;
export type DueJob = (typeof DUE_JOBS)[number];

export interface HealthPause {
  readonly program: PausedProgram;
  readonly reason: PauseReason;
  /** Null: until a person ends it. */
  readonly until: Date | null;
}

/** How Hail itself is doing, without a name that somebody gave. */
export interface StatusHealth {
  /** Of the agents and of everything; a pause of one repository or pull request is not told. */
  readonly pauses: readonly HealthPause[];
  readonly mergingStopped: boolean;
  /** What has been due longest and not started. */
  readonly oldestDue: { readonly job: DueJob; readonly since: Date } | null;
}
export const MOST_PAUSES = 20;

/** The reasons as `src/pipeline/exhaustion.ts` stores them. */
const REASONS: Readonly<Record<string, PauseReason>> = {
  "usage-exhausted": "allowance",
  budget: "allowance",
  auth: "sign-in",
  outdated: "outdated",
};

/**
 * One read for the tables and for the views of the account that only reads.
 * `programs` gives the program of an agent by its id, and by the MD5 of the id,
 * which is all that account sees.
 */
export async function readStatusHealth(
  tx: Queryable,
  programs: ReadonlyMap<string, PausedProgram>,
): Promise<StatusHealth> {
  const pauses = await tx.query<{
    readonly scope: string;
    readonly scope_id: string;
    readonly reason: string;
    readonly until: Date | null;
  }>(
    `SELECT scope, scope_id, reason, until FROM breaker
      WHERE scope IN ('runner', 'global') AND (until IS NULL OR until > now())
      ORDER BY opened_at, md5(scope_id) LIMIT $1`,
    [MOST_PAUSES],
  );
  const due = await tx.query<{ readonly kind: string; readonly since: Date }>(
    `SELECT kind, available_at AS since FROM job
      WHERE state = 'queued' AND available_at <= now() ORDER BY available_at, id LIMIT 1`,
  );
  const stop = await tx.query<{ readonly value: unknown }>(
    "SELECT value FROM runtime_config WHERE key = $1",
    [RUNTIME_KEY_KILL_SWITCH],
  );
  const [oldest] = due.rows;
  const value = stop.rows[0]?.value ?? false;
  return {
    pauses: pauses.rows.map(({ scope, scope_id, reason, until }) => ({
      program: scope === "global" ? "all" : (programs.get(scope_id) ?? "other"),
      reason: Object.hasOwn(REASONS, reason) ? (REASONS[reason] ?? "other") : "other",
      until,
    })),
    mergingStopped: value !== false,
    oldestDue:
      oldest === undefined
        ? null
        : { job: DUE_JOBS.find((job) => job === oldest.kind) ?? "event", since: oldest.since },
  };
}

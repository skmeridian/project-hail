import type { AgentRunRecord } from "./types.js";

/** Silence shorter than this is not worth a word: the row is written every 15 seconds at most. */
const QUIET_MS = 60_000;

/** The facts about a run that {@link describeRun} puts into words. */
export interface RunFacts extends Pick<
  AgentRunRecord,
  "startedAt" | "lastActivityAt" | "finishedAt" | "tool" | "idleLimitMs" | "state" | "failure"
> {
  readonly ended: string | null;
  /** False when a run without an end has no worker any more. */
  readonly supervised: boolean;
  /** The database's time of the read; every span is counted from it. */
  readonly readAt: Date;
}

/** A span as a person says it: `40 s`, `12 min`, `2 h 5 min`. Pure. */
export function span(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1_000));
  if (seconds < 60) return `${String(seconds)} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${String(minutes)} min`;
  const rest = minutes % 60;
  return `${String(Math.floor(minutes / 60))} h${rest === 0 ? "" : ` ${String(rest)} min`}`;
}

/**
 * What a run is doing, or how it ended, in a few words. Pure. Every report
 * uses it, so that they say the same.
 *
 * Invariant: it tells an agent that waits for a tool from one that gives no
 * sign at all, and says when the host will end a silent one. It never calls a
 * run hung: that is the reader's judgment.
 */
export function describeRun(run: RunFacts): string {
  const now = run.readAt.getTime();
  if (run.finishedAt !== null) {
    const took = `after ${span(run.finishedAt.getTime() - run.startedAt.getTime())}`;
    const why = `ended ${took}: ${run.ended ?? run.state}`;
    return run.failure === null ? why : `${why} (${run.failure})`;
  }
  if (!run.supervised) return "its worker is gone; what it wrote so far is in its log";
  const silent = now - (run.lastActivityAt ?? run.startedAt).getTime();
  const limit = run.idleLimitMs === null ? "" : `, is ended after ${span(run.idleLimitMs)}`;
  const quiet = silent < QUIET_MS ? "" : `no sign for ${span(silent)}${limit}`;
  if (run.tool === null) return quiet === "" ? "working" : quiet;
  const tool = `running ${run.tool.name} for ${span(now - run.tool.since.getTime())}`;
  return quiet === "" ? tool : `${tool}; ${quiet}`;
}

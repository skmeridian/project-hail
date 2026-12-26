import type { CheckState, NormalisedCheck, RawCheck } from "./types.js";

/**
 * How bad a state is when two results with one name cannot be ordered. A
 * higher rank wins, so an ambiguous pair never resolves to the greener one.
 */
const SEVERITY: Readonly<Record<CheckState, number>> = {
  success: 0,
  skipped: 1,
  neutral: 2,
  missing: 3,
  stale: 4,
  pending: 5,
  running: 6,
  cancelled: 7,
  "timed-out": 8,
  failure: 9,
};

/** Rank of a state for worst-of comparisons; see {@link latestPerCheck}. */
export function severity(state: CheckState): number {
  return SEVERITY[state];
}

/**
 * Normalises one raw result against the head it is being judged for.
 *
 * Invariants: a result for another commit is `stale` whatever it says, and
 * so is a result that names no commit at all; a completed result with no
 * usable conclusion is a `failure`, never a success; the head comparison is
 * exact (a verdict binds to one commit).
 */
export function normaliseCheck(raw: RawCheck, headSha: string): NormalisedCheck {
  const since = raw.createdAt ?? raw.startedAt;
  const base = {
    name: raw.name,
    ...(raw.source === undefined ? {} : { source: raw.source }),
    ...(raw.sourceId === undefined ? {} : { sourceId: raw.sourceId }),
    ...(raw.otherWorkflow === undefined ? {} : { otherWorkflow: raw.otherWorkflow }),
    ...(raw.pipelineId === undefined ? {} : { pipelineId: raw.pipelineId }),
    ...(raw.runAttempt === undefined ? {} : { runAttempt: raw.runAttempt }),
    ...(raw.url === undefined ? {} : { url: raw.url }),
    ...(since === undefined ? {} : { since }),
    ...(raw.completedAt === undefined ? {} : { completedAt: raw.completedAt }),
  };
  // No commit named: not current. The caller asking "for this head" is not evidence.
  if (raw.headSha === undefined) return { ...base, state: "stale", detail: "no-commit" };
  if (raw.headSha !== headSha) return { ...base, state: "stale" };
  if (raw.status === "queued") {
    return { ...base, state: "pending", ...(raw.awaitsPerson ? { awaitsPerson: true } : {}) };
  }
  if (raw.status === "in_progress") return { ...base, state: "running" };
  switch (raw.conclusion) {
    case "success":
      return { ...base, state: "success" };
    case "failure":
      return { ...base, state: "failure" };
    case "cancelled":
      return { ...base, state: "cancelled" };
    case "skipped":
      return { ...base, state: "skipped" };
    case "neutral":
      return { ...base, state: "neutral" };
    case "timed_out":
      return { ...base, state: "timed-out" };
    case "action_required":
      return { ...base, state: "failure", detail: "action-required" };
    default:
      // `unknown`, or completed with no conclusion at all.
      return { ...base, state: "failure", detail: "unknown-conclusion" };
  }
}

function isSettled(check: NormalisedCheck): boolean {
  return check.state !== "pending" && check.state !== "running" && check.state !== "stale";
}

function completionTime(check: NormalisedCheck): number | null {
  if (check.completedAt === undefined) return null;
  const at = Date.parse(check.completedAt);
  return Number.isNaN(at) ? null : at;
}

/** The one of two same-named results that stands for the name. */
function prefer(a: NormalisedCheck, b: NormalisedCheck): NormalisedCheck {
  // A result for another commit never displaces one for this head.
  if (a.state === "stale" || b.state === "stale") {
    if (a.state === b.state) return a;
    return a.state === "stale" ? b : a;
  }
  // A later attempt of the same run replaces an earlier one, whatever either says.
  if (a.runAttempt !== undefined && b.runAttempt !== undefined && a.runAttempt !== b.runAttempt) {
    return a.runAttempt > b.runAttempt ? a : b;
  }
  // A run still in progress supersedes a finished one: a re-run is under way.
  if (isSettled(a) !== isSettled(b)) return isSettled(a) ? b : a;
  if (isSettled(a)) {
    const at = completionTime(a);
    const bt = completionTime(b);
    if (at !== null && bt !== null && at !== bt) return at > bt ? a : b;
  }
  // No order can be established: take the worse, so ambiguity never reads as green.
  return severity(b.state) > severity(a.state) ? b : a;
}

/**
 * The identity a result is kept under: its name and the stable id of the
 * producer. The display `source` is not part of it: it is chosen by whoever
 * posts the result.
 */
export function checkIdentity(check: {
  readonly name: string;
  readonly sourceId?: string;
}): string {
  return JSON.stringify([check.name, check.sourceId ?? null]);
}

/**
 * Reduces results to one per identity (name and producer id), sorted by name.
 *
 * Invariants: results from different producers never replace each other, so a
 * result posted under a required check's name by another system cannot hide
 * the real one, and results with no producer id are all kept, never
 * collapsed into one. Within one identity a higher run attempt wins; otherwise an
 * unfinished result beats a finished one, the latest completed one wins, and
 * where no order can be proven the worse state wins. The resulting states do
 * not depend on input order.
 */
export function latestPerCheck(checks: readonly NormalisedCheck[]): NormalisedCheck[] {
  const byIdentity = new Map<string, NormalisedCheck>();
  let anonymous = 0;
  for (const check of checks) {
    // "No producer id" is not an identity: two such results may come from different
    // systems, so they are never merged into one (and never hide each other).
    const key =
      check.sourceId === undefined ? `anonymous:${String((anonymous += 1))}` : checkIdentity(check);
    const seen = byIdentity.get(key);
    byIdentity.set(key, seen === undefined ? check : prefer(seen, check));
  }
  return [...byIdentity.values()].sort(byNameOrder);
}

/**
 * The worst of several results, for a requirement that is not bound to a
 * source: every system reporting under the name must pass.
 */
export function worstOf(checks: readonly NormalisedCheck[]): NormalisedCheck | undefined {
  return checks.reduce<NormalisedCheck | undefined>(
    (worst, c) => (worst === undefined || severity(c.state) > severity(worst.state) ? c : worst),
    undefined,
  );
}

/** Stable order by name, then producer id (code-unit comparison, independent of locale). */
export function byNameOrder(
  a: { readonly name: string; readonly sourceId?: string },
  b: { readonly name: string; readonly sourceId?: string },
): number {
  if (a.name !== b.name) return a.name < b.name ? -1 : 1;
  const as = a.sourceId ?? "";
  const bs = b.sourceId ?? "";
  return as < bs ? -1 : as > bs ? 1 : 0;
}

/** Normalises raw results for a head and keeps one per identity; see {@link latestPerCheck}. */
export function normaliseChecks(raws: readonly RawCheck[], headSha: string): NormalisedCheck[] {
  return latestPerCheck(raws.map((raw) => normaliseCheck(raw, headSha)));
}

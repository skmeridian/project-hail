import type { VerdictRecord } from "../../core/types.js";
import type { FindingFingerprint } from "../types.js";
import type { ReviewRound } from "./progress.js";

/** The verdict source of the internal reviewer. Every other source is an external reviewer id. */
const INTERNAL = "internal";

/** Verdict sources that are not a review: a pass recorded because the fixer's declines were accepted. */
const NOT_REVIEWS: readonly string[] = ["decline"];

/** Rounds of one step: at one head, and over the life of the pull request. */
export interface RoundCount {
  readonly atHead: number;
  readonly forPr: number;
}

/** True for a record a reviewer produced at its own head. A carried verdict spent no round. */
function isReview(record: VerdictRecord): boolean {
  return record.carriedFrom === undefined && !NOT_REVIEWS.includes(record.source);
}

function sum(byHead: ReadonlyMap<string, number>, head: string): RoundCount {
  let forPr = 0;
  for (const count of byHead.values()) forPr += count;
  return { atHead: byHead.get(head) ?? 0, forPr };
}

/**
 * Internal review rounds, from the verdict log: one per recorded review.
 *
 * Invariant: only a recorded verdict is a round. A run without a usable
 * result recorded nothing; the retry brake counts those.
 */
export function reviewRounds(log: readonly VerdictRecord[], head: string): RoundCount {
  const byHead = new Map<string, number>();
  for (const row of log) {
    if (!isReview(row) || row.source !== INTERNAL) continue;
    byHead.set(row.headSha, (byHead.get(row.headSha) ?? 0) + 1);
  }
  return sum(byHead, head);
}

/**
 * External review rounds, from the verdict log. The reviewers of one chain
 * answer the same round, so a head counts as many rounds as its busiest
 * reviewer answered.
 */
export function externalRounds(log: readonly VerdictRecord[], head: string): RoundCount {
  const bySource = new Map<string, Map<string, number>>();
  for (const row of log) {
    if (!isReview(row) || row.source === INTERNAL) continue;
    const counts = bySource.get(row.source) ?? new Map<string, number>();
    counts.set(row.headSha, (counts.get(row.headSha) ?? 0) + 1);
    bySource.set(row.source, counts);
  }
  const byHead = new Map<string, number>();
  for (const counts of bySource.values()) {
    for (const [sha, count] of counts) byHead.set(sha, Math.max(byHead.get(sha) ?? 0, count));
  }
  return sum(byHead, head);
}

/** Fix rounds, from the step budget rows of {@link FIX_ROUND_STEP}, one row per head. */
export function fixRoundCount(byHead: Readonly<Record<string, number>>, head: string): RoundCount {
  return sum(new Map(Object.entries(byHead)), head);
}

/** The step name under which a finished fix round is spent in the step budget. */
export const FIX_ROUND_STEP = "fix-run";

/** Reads a stored fingerprint, or null when the row does not hold a well-formed one. */
function fingerprintOf(value: unknown): FindingFingerprint | null {
  if (typeof value !== "object" || value === null) return null;
  const { source, path, line, titleHash } = value as Record<string, unknown>;
  if (source !== "internal" && source !== "external") return null;
  if (path !== null && typeof path !== "string") return null;
  if (line !== null && typeof line !== "number") return null;
  if (typeof titleHash !== "string") return null;
  return { source, path, line, titleHash };
}

/** The blocking findings of a stored verdict. A finding with no severity (an external one) blocks. */
function blockingOf(row: VerdictRecord, severities: readonly string[]): FindingFingerprint[] {
  if (row.verdict === "pass") return [];
  const raw: unknown = row.detail["findings"];
  const items: readonly unknown[] = Array.isArray(raw) ? raw : [];
  return items.flatMap((item) => {
    if (typeof item !== "object" || item === null) return [];
    const { severity, fingerprint } = item as Record<string, unknown>;
    if (typeof severity === "string" && !severities.includes(severity)) return [];
    const print = fingerprintOf(fingerprint);
    return print === null ? [] : [print];
  });
}

/**
 * The review history the no-progress detector reads, from the verdict log in
 * `seq` order.
 *
 * Invariant: nothing is inferred. A claim counts only when the caller read
 * it from a store, and a malformed finding is dropped, never guessed.
 */
export function reviewHistory(
  log: readonly VerdictRecord[],
  claims: Readonly<Record<string, readonly FindingFingerprint[]>>,
  blockingSeverities: readonly string[],
): ReviewRound[] {
  return log.filter(isReview).map((row) => ({
    headSha: row.headSha,
    source: row.source,
    findings: blockingOf(row, blockingSeverities),
    claimedFixed: Object.hasOwn(claims, row.headSha) ? (claims[row.headSha] ?? []) : [],
  }));
}

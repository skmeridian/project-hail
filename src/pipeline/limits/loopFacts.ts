import type { JsonObject, VerdictRecord } from "../../core/types.js";
import type { FindingFingerprint } from "../types.js";
import type { ReviewRound } from "./progress.js";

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

/** Rounds of one step, from its rows in the step ledger ({@link ROUND_STEPS}), one row per head. */
export function roundCount(byHead: Readonly<Record<string, number>>, head: string): RoundCount {
  let forPr = 0;
  for (const count of Object.values(byHead)) forPr += count;
  return { atHead: Object.hasOwn(byHead, head) ? (byHead[head] ?? 0) : 0, forPr };
}

/**
 * How many updates that cost nothing led to a new review: the heads made by a
 * clean update at which a review, internal or external, was then counted.
 *
 * Invariant: it counts heads, so an update recorded twice is one update.
 */
export function reviewedUpdates(
  cleanUpdates: Readonly<Record<string, number>>,
  reviews: readonly Readonly<Record<string, number>>[],
): number {
  const reviewed = (head: string) =>
    reviews.some((byHead) => Object.hasOwn(byHead, head) && (byHead[head] ?? 0) > 0);
  return Object.keys(cleanUpdates).filter(reviewed).length;
}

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

/** Claims by which the fixer says a finding needs no more work. A deferred one stays open. */
const HANDLED: readonly unknown[] = ["fixed", "declined"];

/**
 * The findings the fixer reported as handled, from the detail of one
 * `fix-claims` effect row. What the host judged of a claim is left aside: a
 * finding that comes back after any such claim is one the two do not agree on.
 */
export function handledFindings(detail: JsonObject | null): FindingFingerprint[] {
  const raw: unknown = detail?.["claims"];
  const claims: readonly unknown[] = Array.isArray(raw) ? raw : [];
  return claims.flatMap((claim) => {
    if (typeof claim !== "object" || claim === null) return [];
    const { claimed, fingerprint } = claim as Record<string, unknown>;
    const print = HANDLED.includes(claimed) ? fingerprintOf(fingerprint) : null;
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
  return log.filter(isReview).map((row) => {
    const findings = blockingOf(row, blockingSeverities);
    return {
      headSha: row.headSha,
      source: row.source,
      findings,
      claimedFixed: Object.hasOwn(claims, row.headSha) ? (claims[row.headSha] ?? []) : [],
      ...(row.verdict === "changes" && findings.length === 0 ? { minorOnly: true as const } : {}),
    };
  });
}

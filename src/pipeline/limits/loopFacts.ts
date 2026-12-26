import type { JsonObject, VerdictRecord } from "../../core/types.js";
import { INTERNAL_SOURCE, UNPUSHED_SOURCE } from "../handlers/reviewAtHead.js";
import type { ClaimJudgement, FindingFingerprint } from "../types.js";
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
 * Counts per head with some taken off. Invariant: never below zero, and a
 * head only in `less` counts for nothing.
 */
export function without(
  byHead: Readonly<Record<string, number>>,
  less: Readonly<Record<string, number>>,
): Record<string, number> {
  return Object.fromEntries(
    Object.entries(byHead).map(([head, count]) => [
      head,
      Math.max(0, count - (Object.hasOwn(less, head) ? (less[head] ?? 0) : 0)),
    ]),
  );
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

/** What the host judged of the answers of one fix round, for the no-progress detector. */
export interface FixAnswers {
  /** Findings the round was an attempt at, whatever came of it. */
  readonly attempted: readonly FindingFingerprint[];
  /** Findings whose claimed fix the host could not test. */
  readonly untested: readonly FindingFingerprint[];
  /** Findings claimed as fixed that no named test proves. */
  readonly unproven: readonly FindingFingerprint[];
  /** Judgements this code does not know: text from an older or newer version. They count for nothing. */
  readonly unknown: number;
}

/**
 * How each judgement of the host counts. A deferral, a refused claim and a
 * finding left without an answer are attempts: a fixer that defers everything
 * goes round in the same circle as one whose fixes do not hold.
 *
 * Invariant: the type is exhaustive, so a new judgement cannot be added
 * without deciding here whether it bounds the loop.
 */
const COUNTS_AS: Readonly<Record<ClaimJudgement, "attempted" | "unproven" | "untested">> = {
  verified: "attempted",
  accepted: "attempted",
  refuted: "attempted",
  rejected: "attempted",
  deferred: "attempted",
  unanswered: "attempted",
  unproven: "unproven",
  "infra-error": "untested",
};

function isJudgement(value: unknown): value is ClaimJudgement {
  return typeof value === "string" && Object.hasOwn(COUNTS_AS, value);
}

/**
 * Reads the detail of one `fix-claims` effect row.
 *
 * Invariant: only the host's own judgement (`judged`) is used. What the agent
 * claimed is never read, so no choice of words changes what is counted. A
 * judgement this code does not know counts for nothing and is reported in
 * `unknown`.
 */
export function fixAnswers(detail: JsonObject | null): FixAnswers {
  const raw: unknown = detail?.["claims"];
  const claims: readonly unknown[] = Array.isArray(raw) ? raw : [];
  const read = {
    attempted: [] as FindingFingerprint[],
    unproven: [] as FindingFingerprint[],
    untested: [] as FindingFingerprint[],
  };
  let unknown = 0;
  for (const claim of claims) {
    if (typeof claim !== "object" || claim === null) continue;
    const { judged, fingerprint } = claim as Record<string, unknown>;
    if (!isJudgement(judged)) {
      unknown += 1;
      continue;
    }
    const print = fingerprintOf(fingerprint);
    if (print !== null) read[COUNTS_AS[judged]].push(print);
  }
  return { ...read, unknown };
}

/**
 * The review history the no-progress detector reads, from the verdict log in
 * `seq` order.
 *
 * `checksConfigured`: the repository has commands with which the host can test
 * a claim. With them an unproven fix is an attempt (the fixer named no test
 * that proves it), and an untested one is a fault of the run, which counts for
 * nothing. Without them no claim can ever be tested, which is a finding of its
 * own for both (`claims-untestable`).
 *
 * Invariant: nothing is inferred. An answer counts only when the caller read
 * it from a store, and a malformed finding is dropped, never guessed.
 */
export function reviewHistory(
  log: readonly VerdictRecord[],
  answers: Readonly<Record<string, FixAnswers>>,
  blockingSeverities: readonly string[],
  checksConfigured: boolean,
): ReviewRound[] {
  return log.filter(isReview).map((row) => {
    const findings = blockingOf(row, blockingSeverities);
    const answer = Object.hasOwn(answers, row.headSha) ? answers[row.headSha] : undefined;
    const { attempted = [], unproven = [], untested = [] } = answer ?? {};
    return {
      headSha: row.headSha,
      // A fix of shadow mode is the same loop: its review continues the internal one.
      source: row.source === UNPUSHED_SOURCE ? INTERNAL_SOURCE : row.source,
      findings,
      attempted: checksConfigured ? [...attempted, ...unproven] : attempted,
      untestable: checksConfigured ? [] : [...untested, ...unproven],
      ...(row.verdict === "changes" && findings.length === 0 ? { minorOnly: true as const } : {}),
    };
  });
}

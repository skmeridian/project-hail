import { LIMIT_BOUNDS } from "../../util/limitBounds.js";
import { FINGERPRINT_LINE_WINDOW, sameFinding } from "../types.js";
import type { FindingFingerprint } from "../types.js";

/** One recorded review of one head by one source, with what the fixer then claimed. Oldest first in a history. */
export interface ReviewRound {
  readonly headSha: string;
  /** The tree id of the head commit, when the host read it. */
  readonly headTree?: string;
  /** `internal`, or an external reviewer id. */
  readonly source: string;
  /** The host-computed fingerprints of the review's blocking findings; empty for a pass. */
  readonly findings: readonly FindingFingerprint[];
  /** The review asked for changes and raised no blocking finding. */
  readonly minorOnly?: true;
  /** The findings a fix round answered or left open after this review, by the host's judgement. */
  readonly attempted: readonly FindingFingerprint[];
  /** The findings whose claimed fix nobody can test, because the repository has no checks configured. */
  readonly untestable: readonly FindingFingerprint[];
}

/** Thresholds of the no-progress detector. */
export interface NoProgressConfig {
  /** Times one finding may come back after a fix round. */
  readonly maxRepeatedFindings: number;
  /** Consecutive rounds in which the number of findings did not go down. */
  readonly stalledRounds: number;
  /** Consecutive rounds in which a reviewer raised a new, different finding on the same lines. */
  readonly flipFlopRounds: number;
  /** Lines within which two findings on one file are the same place. */
  readonly lineWindow: number;
}

/** The detector's thresholds when none are configured. */
export const DEFAULT_NO_PROGRESS: NoProgressConfig = {
  maxRepeatedFindings: LIMIT_BOUNDS["no_progress.max_repeated_findings"].default,
  stalledRounds: LIMIT_BOUNDS["no_progress.stalled_rounds"].default,
  flipFlopRounds: LIMIT_BOUNDS["no_progress.flip_flop_rounds"].default,
  lineWindow: FINGERPRINT_LINE_WINDOW,
};

/** Whether the loop is converging, and if not, the one reason. */
export type Progress =
  | { readonly kind: "progress" }
  | {
      readonly kind: "no-progress";
      readonly reason: "oscillation";
      readonly cause: "tree-repeated";
      readonly headSha: string;
      readonly earlierHeadSha: string;
    }
  | {
      readonly kind: "no-progress";
      readonly reason: "oscillation";
      readonly cause: "finding-returned";
      readonly source: string;
      readonly finding: FindingFingerprint;
    }
  | {
      readonly kind: "no-progress";
      /** `claims-untestable`: the same, but no check is configured with which to test the claimed fixes. */
      readonly reason: "repeated-finding" | "claims-untestable";
      readonly source: string;
      readonly finding: FindingFingerprint;
      readonly times: number;
    }
  | {
      readonly kind: "no-progress";
      readonly reason: "reviewer-flip-flop";
      readonly source: string;
      readonly path: string;
      readonly rounds: number;
    }
  | {
      readonly kind: "no-progress";
      readonly reason: "findings-not-decreasing";
      readonly source: string;
      readonly counts: readonly number[];
    }
  | {
      readonly kind: "no-progress";
      readonly reason: "only-minor-findings";
      readonly source: string;
      readonly rounds: number;
    };

/** One source's rounds with repeated reviews of the same head folded into the newest. */
function roundsOf(history: readonly ReviewRound[], source: string): ReviewRound[] {
  const rounds: ReviewRound[] = [];
  for (const round of history) {
    if (round.source !== source) continue;
    const last = rounds.at(-1);
    if (last !== undefined && last.headSha === round.headSha) {
      const attempted = [...last.attempted, ...round.attempted];
      const untestable = [...last.untestable, ...round.untestable];
      rounds[rounds.length - 1] = { ...round, attempted, untestable };
    } else {
      rounds.push(round);
    }
  }
  return rounds;
}

function treeRepeated(history: readonly ReviewRound[]): Progress | null {
  const latest = history.at(-1);
  if (latest?.headTree === undefined) return null;
  let changedSince = false;
  for (let i = history.length - 2; i >= 0; i -= 1) {
    const earlier = history[i];
    if (earlier?.headTree === undefined) continue;
    if (earlier.headTree !== latest.headTree) {
      changedSince = true;
    } else if (changedSince && earlier.headSha !== latest.headSha) {
      return {
        kind: "no-progress",
        reason: "oscillation",
        cause: "tree-repeated",
        headSha: latest.headSha,
        earlierHeadSha: earlier.headSha,
      };
    }
  }
  return null;
}

function judgeSource(rounds: readonly ReviewRound[], config: NoProgressConfig): Progress | null {
  const latest = rounds.at(-1);
  if (latest === undefined) return null;
  const source = latest.source;
  const has = (round: ReviewRound | undefined, finding: FindingFingerprint): boolean =>
    round?.findings.some((other) => sameFinding(other, finding, config.lineWindow)) === true;
  const stop = { kind: "no-progress", source } as const;

  for (const finding of latest.findings) {
    let seen = false;
    for (const round of rounds.slice(0, -1)) {
      if (has(round, finding)) seen = true;
      else if (seen) {
        return { ...stop, reason: "oscillation", cause: "finding-returned", finding };
      }
    }
  }

  for (const finding of latest.findings) {
    const among = (list: readonly FindingFingerprint[] | undefined): boolean =>
      list?.some((other) => sameFinding(other, finding, config.lineWindow)) === true;
    let times = 0;
    let untestable = 0;
    for (let i = 0; i + 1 < rounds.length; i += 1) {
      if (!has(rounds[i], finding) || !has(rounds[i + 1], finding)) continue;
      if (among(rounds[i]?.attempted)) times += 1;
      else if (among(rounds[i]?.untestable)) untestable += 1;
    }
    if (times >= config.maxRepeatedFindings) {
      return { ...stop, reason: "repeated-finding", finding, times };
    }
    if (untestable > 0 && times + untestable >= config.maxRepeatedFindings) {
      return { ...stop, reason: "claims-untestable", finding, times: times + untestable };
    }
  }

  for (const finding of latest.findings) {
    let current = finding;
    let streak = 1;
    for (let i = rounds.length - 2; i >= 0 && streak < config.flipFlopRounds; i -= 1) {
      const previous = rounds[i];
      const fresh = previous !== undefined && !has(previous, current);
      const place = previous?.findings.find((other) =>
        samePlace(other, current, config.lineWindow),
      );
      if (!fresh || place === undefined) break;
      current = place;
      streak += 1;
    }
    if (streak >= config.flipFlopRounds && finding.path !== null) {
      return { ...stop, reason: "reviewer-flip-flop", path: finding.path, rounds: streak };
    }
  }

  const minor = rounds.length - 1 - rounds.findLastIndex((round) => round.minorOnly !== true);
  if (minor >= config.stalledRounds)
    return { ...stop, reason: "only-minor-findings", rounds: minor };

  const counts = rounds.slice(-(config.stalledRounds + 1)).map((round) => round.findings.length);
  const stalled =
    counts.length === config.stalledRounds + 1 &&
    counts.every((count, i) => count > 0 && (i === 0 || count >= (counts[i - 1] ?? 0)));
  return stalled ? { ...stop, reason: "findings-not-decreasing", counts } : null;
}

/** True when two findings sit on the same lines of the same file. Unknown path or line: never the same place. */
function samePlace(a: FindingFingerprint, b: FindingFingerprint, lineWindow: number): boolean {
  if (a.path === null || a.path !== b.path) return false;
  if (a.line === null || b.line === null) return false;
  return Math.abs(a.line - b.line) <= lineWindow;
}

/**
 * Decides from the recorded reviews and fix claims of one pull request
 * whether the loop has stopped converging. Reasons, first match wins:
 * the head tree equals an earlier head's tree with a different tree in
 * between; a finding that went away has come back; a finding came back
 * `maxRepeatedFindings` times after a fix round (with a reason of its own
 * when claimed fixes could not be tested for want of checks); a reviewer
 * raised a new, different finding on the same lines for `flipFlopRounds`
 * rounds running; a reviewer asked for changes `stalledRounds` rounds running
 * without one blocking finding; the number of findings did not go down over
 * `stalledRounds` rounds.
 *
 * Invariants: only recorded rounds count (nothing is inferred from a missing
 * one); each source is judged on its own history, so two reviewers never
 * make each other look stuck; several reviews of one head are one round;
 * only findings still open in the newest round can stop the loop.
 */
export function detectNoProgress(
  history: readonly ReviewRound[],
  config: NoProgressConfig,
): Progress {
  const tree = treeRepeated(history);
  if (tree !== null) return tree;
  const sources = [...new Set(history.map((round) => round.source))].sort();
  for (const source of sources) {
    const verdict = judgeSource(roundsOf(history, source), config);
    if (verdict !== null) return verdict;
  }
  return { kind: "progress" };
}

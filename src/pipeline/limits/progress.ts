import { LIMIT_BOUNDS } from "../../util/limitBounds.js";
import { DEFAULT_LINE_WINDOW, sameFinding } from "../protocol/fingerprint.js";
import type { FingerprintedFinding } from "../protocol/fingerprint.js";

/** A blocking finding as a review raised it. `file` is untrusted text, compared only. */
export interface RoundFinding extends FingerprintedFinding {
  readonly file?: string;
}

/** One recorded review of one head by one source, with what the fixer then claimed. Oldest first in a history. */
export interface ReviewRound {
  readonly headSha: string;
  /** The tree id of the head commit, when the host read it. */
  readonly headTree?: string;
  /** `internal`, or an external reviewer id. */
  readonly source: string;
  /** The blocking findings of the review; empty for a pass. */
  readonly findings: readonly RoundFinding[];
  /** Fingerprints the fixer claimed to have fixed in answer to this review. */
  readonly claimedFixed: readonly string[];
}

/** Thresholds of the no-progress detector. */
export interface NoProgressConfig {
  /** Times one finding may come back after a claimed fix. */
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
  lineWindow: DEFAULT_LINE_WINDOW,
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
      readonly fingerprint: string;
    }
  | {
      readonly kind: "no-progress";
      readonly reason: "repeated-finding";
      readonly source: string;
      readonly fingerprint: string;
      readonly times: number;
    }
  | {
      readonly kind: "no-progress";
      readonly reason: "reviewer-flip-flop";
      readonly source: string;
      readonly file: string;
      readonly rounds: number;
    }
  | {
      readonly kind: "no-progress";
      readonly reason: "findings-not-decreasing";
      readonly source: string;
      readonly counts: readonly number[];
    };

/** One source's rounds with repeated reviews of the same head folded into the newest. */
function roundsOf(history: readonly ReviewRound[], source: string): ReviewRound[] {
  const rounds: ReviewRound[] = [];
  for (const round of history) {
    if (round.source !== source) continue;
    const last = rounds.at(-1);
    if (last !== undefined && last.headSha === round.headSha) {
      const claimedFixed = [...new Set([...last.claimedFixed, ...round.claimedFixed])];
      rounds[rounds.length - 1] = { ...round, claimedFixed };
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
  const has = (round: ReviewRound | undefined, finding: RoundFinding): boolean =>
    round?.findings.some((other) => sameFinding(other, finding, config.lineWindow)) === true;
  const stop = { kind: "no-progress", source } as const;

  for (const finding of latest.findings) {
    let seen = false;
    for (const round of rounds.slice(0, -1)) {
      if (has(round, finding)) seen = true;
      else if (seen) {
        const fingerprint = finding.fingerprint;
        return { ...stop, reason: "oscillation", cause: "finding-returned", fingerprint };
      }
    }
  }

  for (const finding of latest.findings) {
    let times = 0;
    for (let i = 0; i + 1 < rounds.length; i += 1) {
      const claimed = rounds[i]?.claimedFixed.includes(finding.fingerprint) === true;
      if (claimed && has(rounds[i], finding) && has(rounds[i + 1], finding)) times += 1;
    }
    if (times >= config.maxRepeatedFindings) {
      return { ...stop, reason: "repeated-finding", fingerprint: finding.fingerprint, times };
    }
  }

  for (const finding of latest.findings) {
    let current = finding;
    let streak = 1;
    for (let i = rounds.length - 2; i >= 0 && streak < config.flipFlopRounds; i -= 1) {
      const previous = rounds[i];
      const fresh = previous?.findings.every((other) => other.fingerprint !== current.fingerprint);
      const place = previous?.findings.find((other) =>
        samePlace(other, current, config.lineWindow),
      );
      if (fresh !== true || place === undefined) break;
      current = place;
      streak += 1;
    }
    if (streak >= config.flipFlopRounds && finding.file !== undefined) {
      return { ...stop, reason: "reviewer-flip-flop", file: finding.file, rounds: streak };
    }
  }

  const counts = rounds.slice(-(config.stalledRounds + 1)).map((round) => round.findings.length);
  const stalled =
    counts.length === config.stalledRounds + 1 &&
    counts.every((count, i) => count > 0 && (i === 0 || count >= (counts[i - 1] ?? 0)));
  return stalled ? { ...stop, reason: "findings-not-decreasing", counts } : null;
}

/** True when two findings sit on the same lines of the same file. Unknown file or line: never the same place. */
function samePlace(a: RoundFinding, b: RoundFinding, lineWindow: number): boolean {
  if (a.file === undefined || a.file !== b.file) return false;
  if (a.line === undefined || b.line === undefined) return false;
  return Math.abs(a.line - b.line) <= lineWindow;
}

/**
 * Decides from the recorded reviews and fix claims of one pull request
 * whether the loop has stopped converging. Reasons, first match wins:
 * the head tree equals an earlier head's tree with a different tree in
 * between; a finding that went away has come back; a finding came back
 * `maxRepeatedFindings` times after the fixer claimed it fixed; a reviewer
 * raised a new, different finding on the same lines for `flipFlopRounds`
 * rounds running; the number of findings did not go down over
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

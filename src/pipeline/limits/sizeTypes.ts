import { LIMIT_BOUNDS } from "../../util/limitBounds.js";

/**
 * What happens at a size limit: `stop` ends the loop with one notice, `park`
 * posts one notice and waits for a command, `warn` continues and says so once.
 */
export type LimitAction = "stop" | "park" | "warn";

/** One numeric limit with its action. `max` is inclusive: a value equal to it is within the limit. */
export interface SizeLimit {
  readonly max: number;
  readonly action: LimitAction;
}

/** How far fixer commits may grow a pull request beyond its size at opt-in. */
export interface GrowthLimit {
  /** Allowed growth as a percentage of the changed lines at opt-in. */
  readonly percent: number;
  /** Lines always allowed, so a small pull request is not held to a few lines. */
  readonly floorLines: number;
  readonly action: LimitAction;
}

/** The size limits of one repository. Every number is host-computed from the diff, never judged by a model. */
export interface SizeLimitsConfig {
  /** Generated, lock and vendored files: their lines and file count are left out of every limit. */
  readonly excludedPaths: readonly string[];
  readonly pr: { readonly maxChangedLines: SizeLimit; readonly maxFiles: SizeLimit };
  readonly file: { readonly maxLines: SizeLimit };
  readonly fix: { readonly maxChangedLinesPerRound: SizeLimit; readonly maxGrowth: GrowthLimit };
}

/** Paths excluded unless configured otherwise: lockfiles, vendored trees and generated output. */
export const DEFAULT_EXCLUDED_PATHS: readonly string[] = [
  "*.lock",
  "*-lock.json",
  "*-lock.yaml",
  "go.sum",
  "vendor/**",
  "third_party/**",
  "node_modules/**",
  "*.min.js",
  "*.min.css",
  "*.snap",
  "*.generated.*",
  "*.pb.go",
];

/** The size limits in force when a repository configures none. */
export const DEFAULT_SIZE_LIMITS: SizeLimitsConfig = {
  excludedPaths: DEFAULT_EXCLUDED_PATHS,
  pr: {
    maxChangedLines: { max: LIMIT_BOUNDS["pr.max_changed_lines"].default, action: "stop" },
    maxFiles: { max: LIMIT_BOUNDS["pr.max_files"].default, action: "stop" },
  },
  file: { maxLines: { max: LIMIT_BOUNDS["file.max_lines"].default, action: "warn" } },
  fix: {
    maxChangedLinesPerRound: {
      max: LIMIT_BOUNDS["fix.max_changed_lines_per_round"].default,
      action: "stop",
    },
    maxGrowth: {
      percent: LIMIT_BOUNDS["fix.max_growth.percent"].default,
      floorLines: LIMIT_BOUNDS["fix.max_growth.floor_lines"].default,
      action: "stop",
    },
  },
};

/** One file of a diff, as `git diff --numstat` and a line count at each side report it. */
export interface DiffStatFile {
  /** Repository path after the change. Untrusted text: compared and reported, never interpreted. */
  readonly path: string;
  /** Lines added and removed; null for binary content. */
  readonly addedLines: number | null;
  readonly deletedLines: number | null;
  /** Lines in the file before and after the change. Omitted or null: not counted, so `file.max_lines` cannot judge it. */
  readonly linesBefore?: number | null;
  readonly linesAfter?: number | null;
}

/** A file that counts towards the limits. */
export interface MeasuredFile {
  readonly path: string;
  readonly changedLines: number;
  readonly linesBefore: number | null;
  readonly linesAfter: number | null;
}

/** The size of a change after excluded paths were taken out. */
export interface ChangeMeasure {
  /** Added plus removed lines in counted files. */
  readonly changedLines: number;
  /** Counted files. */
  readonly files: number;
  /** Lines and files left out because their path is excluded. */
  readonly excludedLines: number;
  readonly excludedFiles: number;
  /** The counted file with the most changed lines; ties go to the first path in code-unit order. */
  readonly largestFile: { readonly path: string; readonly changedLines: number } | null;
  /** Every counted file, sorted by path. */
  readonly counted: readonly MeasuredFile[];
}

/** What {@link ChangeMeasure}s the size limits are judged on. */
export interface SizeFacts {
  /** The whole pull request: base to head. */
  readonly pr: ChangeMeasure;
  /** What one fixer round changed, measured before the host pushes it. */
  readonly fixRound?: ChangeMeasure;
  /** For `fix.max_growth`. Omitted: the limit is not judged (no fixer has pushed yet). */
  readonly fixes?: {
    /** Changed lines of the pull request when it was opted in. */
    readonly changedLinesAtOptIn: number;
    /** Changed lines of every fixer push so far, the round being judged included. */
    readonly changedLinesByFixes: number;
  };
}

/** The size limits, by configuration path. */
export type SizeLimitId =
  | "pr.max_changed_lines"
  | "pr.max_files"
  | "file.max_lines"
  | "fix.max_changed_lines_per_round"
  | "fix.max_growth";

/**
 * One size limit that was passed.
 *
 * Invariant: `fixable` is always false. A fixer cannot make a pull request
 * smaller, so a size finding is never handed to one: it stops, parks or
 * advises, and only a human (split the change, raise the limit) resolves it.
 */
export interface SizeFinding {
  readonly limit: SizeLimitId;
  readonly action: LimitAction;
  readonly fixable: false;
  readonly actual: number;
  readonly max: number;
  /** The file, for `file.max_lines`. Untrusted text. */
  readonly path?: string;
  /** True when the file was already over the limit and the change did not make it longer: advice only. */
  readonly preexisting?: true;
}

/** The size limits applied to one change. `outcome` is the most severe action among the findings. */
export interface SizeEvaluation {
  readonly outcome: "ok" | LimitAction;
  readonly findings: readonly SizeFinding[];
}

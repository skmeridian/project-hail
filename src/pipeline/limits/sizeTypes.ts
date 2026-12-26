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
  /** The most lines all fixes together may change, however large the pull request is. */
  readonly maxLines: number;
  readonly action: LimitAction;
}

/** A lockfile and the manifests that justify it. Names are file names, matched exactly. */
export interface LockfileRule {
  readonly lockfile: string;
  /** The lockfile is left out only when one of these is in the same directory, in the base tree and in the head tree. */
  readonly manifests: readonly string[];
}

/**
 * What is left out of the size limits. Nothing here can be chosen by the
 * author of a pull request through a file name alone: a file is excluded
 * because it is a known lockfile sitting next to its manifest, because the
 * operator's configuration lists its path, or because the base branch
 * already marks it generated.
 */
export interface SizeExclusions {
  readonly lockfiles: readonly LockfileRule[];
  /** Path patterns from the operator's configuration. Empty unless configured. */
  readonly excludedPaths: readonly string[];
}

/** Facts about the repository tree that the host reads and passes in as data. */
export interface SizeTreeFacts {
  /**
   * Changed paths that the BASE branch marks generated (its `.gitattributes`,
   * attribute `linguist-generated`). Never the pull request's own attributes:
   * the author writes those.
   */
  readonly baseGeneratedPaths: readonly string[];
  /** Paths of package manifests that exist in the head tree, at least those beside a changed lockfile. */
  readonly manifestPaths: readonly string[];
  /**
   * The same for the BASE tree. A lockfile is left out only when its manifest
   * is in both: the author writes the head tree, so a manifest added by the
   * pull request itself excuses nothing.
   */
  readonly baseManifestPaths: readonly string[];
}

/** The size limits of one repository. Every number is host-computed from the diff, never judged by a model. */
export interface SizeLimitsConfig extends SizeExclusions {
  readonly pr: { readonly maxChangedLines: SizeLimit; readonly maxFiles: SizeLimit };
  readonly file: { readonly maxLines: SizeLimit };
  readonly fix: { readonly maxChangedLinesPerRound: SizeLimit; readonly maxGrowth: GrowthLimit };
}

const rule = (lockfile: string, ...manifests: string[]): LockfileRule => ({ lockfile, manifests });

/**
 * Lockfiles excluded unless configured otherwise, each with the manifest it
 * belongs to. There is deliberately no default pattern such as `vendor/**`
 * or `*.generated.*`, and a bare lockfile name is not enough: a file called
 * `yarn.lock` in a directory with no `package.json` counts in full.
 */
export const DEFAULT_LOCKFILES: readonly LockfileRule[] = [
  rule("package-lock.json", "package.json"),
  rule("npm-shrinkwrap.json", "package.json"),
  rule("pnpm-lock.yaml", "package.json"),
  rule("yarn.lock", "package.json"),
  rule("bun.lock", "package.json"),
  rule("bun.lockb", "package.json"),
  rule("Cargo.lock", "Cargo.toml"),
  rule("go.sum", "go.mod"),
  rule("poetry.lock", "pyproject.toml"),
  rule("uv.lock", "pyproject.toml"),
  rule("Pipfile.lock", "Pipfile"),
  rule("Gemfile.lock", "Gemfile"),
  rule("composer.lock", "composer.json"),
  rule("gradle.lockfile", "build.gradle", "build.gradle.kts"),
  rule("mix.lock", "mix.exs"),
  rule("pubspec.lock", "pubspec.yaml"),
  rule("Podfile.lock", "Podfile"),
  rule("Package.resolved", "Package.swift"),
  rule("flake.lock", "flake.nix"),
];

/** The size limits in force when a repository configures none. */
export const DEFAULT_SIZE_LIMITS: SizeLimitsConfig = {
  lockfiles: DEFAULT_LOCKFILES,
  excludedPaths: [],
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
      maxLines: LIMIT_BOUNDS["fix.max_growth.max_lines"].default,
      action: "stop",
    },
  },
};

/** One file of a diff, as `git diff --numstat` and a line count at each side report it. */
export interface DiffStatFile {
  /** Repository path after the change. Untrusted text: compared and reported, never interpreted. */
  readonly path: string;
  /** Where a renamed file was before, when the source pairs renames. */
  readonly oldPath?: string;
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
  /** Lines and files left out: lockfiles, operator-listed paths and files the base branch marks generated. */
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
  /** For `fix.max_growth`. Omitted: the limit is not judged (the step is no fix). */
  readonly fixes?: FixTotals;
}

/** What the fixer's pushes have changed together. */
export interface FixTotals {
  /** Changed lines of the pull request before the first fix. Null: not known, and then only the floor is allowed. */
  readonly changedLinesBefore: number | null;
  /** Changed lines of every fixer push so far; before a push, the round being judged included. */
  readonly changedLinesByFixes: number;
}

/**
 * A change that could not be measured. It is never taken for a small one:
 * the governor stops when `totals` alone are past a hard ceiling, and
 * otherwise lets no round start until the change can be measured.
 */
export interface UnmeasuredSize {
  readonly unmeasured:
    | "file-list-truncated"
    | "file-list-unreadable"
    | "checkout-unreadable"
    | "sources-disagree"
    /** Nobody has measured it, and the asker only plans: the job that runs the step will. */
    | "not-measured-yet";
  /** The forge's own totals, nothing left out. Null: not known. */
  readonly totals: { readonly changedLines: number | null; readonly files: number | null };
}

/** The answer to a planning question about a change nobody has measured yet. */
export const NOT_MEASURED_YET: UnmeasuredSize = {
  unmeasured: "not-measured-yet",
  totals: { changedLines: null, files: null },
};

/** A measured pull request, with the state of the base branch it was compared with. */
export interface MeasuredPull {
  readonly baseBranch: string;
  readonly baseSha: string;
  readonly pr: ChangeMeasure;
}

/** The measured change, or why there is no measurement. */
export type SizeReading = SizeFacts | UnmeasuredSize;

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
  /** For `fix.max_growth`: the size before the first fix is not known, so `max` is the floor alone. */
  readonly beforeUnknown?: true;
}

/** The size limits applied to one change. `outcome` is the most severe action among the findings. */
export interface SizeEvaluation {
  readonly outcome: "ok" | LimitAction;
  readonly findings: readonly SizeFinding[];
}

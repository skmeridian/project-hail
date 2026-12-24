/**
 * The context budgeter: hands an agent exactly the context it needs and no
 * more, and says so whenever something was cut.
 *
 * Invariant protected here: context is never truncated silently. Every cut
 * leaves an explicit note inside the text, so a model (and a human reading
 * the transcript) knows the picture is partial. All functions are pure and
 * accept both `\n` and `\r\n` line endings.
 */
import { estimateTokensFromChars } from "../core/usage.js";

/** A piece of context after trimming. */
export interface Trimmed {
  readonly text: string;
  readonly truncated: boolean;
  /** Estimated tokens of `text`. */
  readonly tokens: number;
  /** Lines removed. */
  readonly omittedLines: number;
}

/** Estimated tokens of a text. Errs high; see `estimateTokensFromChars`. */
export function estimateTokens(text: string): number {
  return estimateTokensFromChars(text.length);
}

function splitLines(text: string): string[] {
  return text.split(/\r?\n/u);
}

function note(omitted: number, what: string): string {
  return `[... ${String(omitted)} ${what} omitted by Hail to fit the context budget ...]`;
}

/** Tokens set aside for one truncation note. */
const NOTE_TOKENS = 30;

function whole(text: string): Trimmed {
  return { text, truncated: false, tokens: estimateTokens(text), omittedLines: 0 };
}

/** Takes lines from the front (or the back) while they fit in `budget` tokens. */
function takeLines(lines: readonly string[], budget: number, fromEnd: boolean): string[] {
  const taken: string[] = [];
  let used = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[fromEnd ? lines.length - 1 - i : i] ?? "";
    used += estimateTokens(line) + 1;
    if (used > budget) break;
    taken.push(line);
  }
  return fromEnd ? taken.reverse() : taken;
}

/**
 * Trims a text to a token budget at line boundaries. `keep` chooses what
 * survives: the `head`, the `tail`, or `both` ends with the middle removed.
 * The removed part is replaced by one note stating how many lines went.
 */
export function trimText(
  text: string,
  maxTokens: number,
  keep: "head" | "tail" | "both" = "head",
): Trimmed {
  if (estimateTokens(text) <= maxTokens) return whole(text);
  const lines = splitLines(text);
  const budget = Math.max(0, maxTokens - NOTE_TOKENS);
  const head =
    keep === "tail" ? [] : takeLines(lines, keep === "both" ? budget / 2 : budget, false);
  const rest = lines.slice(head.length);
  const tail = keep === "head" ? [] : takeLines(rest, keep === "both" ? budget / 2 : budget, true);
  const omitted = lines.length - head.length - tail.length;
  const out = [...head, note(omitted, "lines"), ...tail].join("\n");
  return { text: out, truncated: true, tokens: estimateTokens(out), omittedLines: omitted };
}

const FAILURE_LINE = /\b(?:error|errors|failed|failure|failures|fail|panic|exception|fatal)\b/iu;

/**
 * Trims the output of a failed check to the failing part. Keeps a little
 * context before the first line that looks like a failure, then as much as
 * fits from there, and always the tail (where summaries and exit codes are).
 * When no line looks like a failure, the tail is kept.
 */
export function trimCheckOutput(output: string, maxTokens: number, contextLines = 5): Trimmed {
  if (estimateTokens(output) <= maxTokens) return whole(output);
  const lines = splitLines(output);
  const first = lines.findIndex((line) => FAILURE_LINE.test(line));
  if (first === -1) return trimText(output, maxTokens, "tail");
  const from = Math.max(0, first - contextLines);
  const focused = trimText(
    lines.slice(from).join("\n"),
    Math.max(0, maxTokens - NOTE_TOKENS),
    "both",
  );
  if (from === 0) return focused;
  const text = `${note(from, "leading lines")}\n${focused.text}`;
  return {
    text,
    truncated: true,
    tokens: estimateTokens(text),
    omittedLines: from + focused.omittedLines,
  };
}

/** One file of a diff. */
export interface DiffFile {
  readonly path: string;
  /** The file's patch text (hunks). */
  readonly patch: string;
}

/** A diff after trimming. */
export interface TrimmedDiff {
  /** Files kept, in the original order; a kept file's patch may itself be cut. */
  readonly files: readonly DiffFile[];
  /** Paths left out entirely. */
  readonly omittedPaths: readonly string[];
  /** Paths whose patch was cut. */
  readonly truncatedPaths: readonly string[];
  /** Estimated tokens of the kept patches. */
  readonly tokens: number;
  /** Text to put in the prompt after the diff; `null` when nothing was cut. */
  readonly note: string | null;
}

/**
 * Fits a diff into a token budget. Small files are kept whole first, because
 * many complete small patches tell a reviewer more than one huge partial
 * one; a file that does not fit is cut at `perFileMaxTokens`, and files that
 * still do not fit are left out by name. The original file order is kept and
 * the note lists exactly what is missing, so the agent can ask for it or read
 * it from the workspace instead of guessing.
 */
export function trimDiff(
  files: readonly DiffFile[],
  maxTokens: number,
  perFileMaxTokens: number = Math.max(1, Math.floor(maxTokens / 4)),
): TrimmedDiff {
  const order = files
    .map((file, index) => ({ file, index, tokens: estimateTokens(file.patch) }))
    .sort((a, b) => a.tokens - b.tokens || a.index - b.index);
  const kept = new Map<number, DiffFile>();
  const truncatedPaths: string[] = [];
  let used = 0;
  for (const { file, index, tokens } of order) {
    const remaining = maxTokens - used;
    if (tokens <= remaining) {
      kept.set(index, file);
      used += tokens;
      continue;
    }
    const cap = Math.min(perFileMaxTokens, remaining);
    if (cap < 40) continue; // not enough room for a useful excerpt
    const cut = trimText(file.patch, cap, "head");
    kept.set(index, { path: file.path, patch: cut.text });
    truncatedPaths.push(file.path);
    used += cut.tokens;
  }
  const omittedPaths = files.filter((_, index) => !kept.has(index)).map((file) => file.path);
  const parts: string[] = [];
  if (truncatedPaths.length > 0) parts.push(`patches cut short: ${truncatedPaths.join(", ")}`);
  if (omittedPaths.length > 0) parts.push(`files left out entirely: ${omittedPaths.join(", ")}`);
  return {
    files: files.flatMap((_, index) => kept.get(index) ?? []),
    omittedPaths,
    truncatedPaths,
    tokens: used,
    note:
      parts.length === 0
        ? null
        : `[Hail trimmed this diff to fit the context budget; ${parts.join("; ")}. ` +
          "Read those files in the workspace if they matter.]",
  };
}

/** Facts for choosing between a full and an incremental review. */
export interface ReviewModeInputs {
  /** `gate`: the final review before a merge. `round`: a review inside the fix loop. */
  readonly purpose: "round" | "gate";
  /** Head commit of the last recorded review, or `null` when there is none. */
  readonly lastReviewedHead: string | null;
  /**
   * True when the last reviewed head is an ancestor of the current head, so a
   * diff between them is exactly "what changed since"; `undefined` when unknown.
   */
  readonly lastReviewedIsAncestor: boolean | undefined;
  /**
   * True when the base branch was merged in since the last review and the
   * base's changes touch files the pull request also changes; `undefined`
   * when unknown.
   */
  readonly baseMergeOverlaps: boolean | undefined;
  /** Estimated tokens of the diff since the last reviewed head (the fix delta). */
  readonly deltaTokens: number | undefined;
  /** Estimated tokens of the whole pull request diff. */
  readonly fullTokens: number;
  /** Incremental reviews since the last full one. */
  readonly incrementalStreak: number;
  /** After this many incremental reviews in a row, review in full again. */
  readonly maxIncrementalStreak: number;
}

/** What an incremental review is handed, in priority order when context must be trimmed. */
export const INCREMENTAL_CONTEXT = ["fix-delta", "prior-findings", "full-diff"] as const;

/** How to review: everything afresh, or focused on what changed since a reviewed head. */
export type ReviewMode =
  | { readonly mode: "full"; readonly reason: string }
  | {
      readonly mode: "incremental";
      readonly since: string;
      /**
       * Always all three: the delta to focus on, the earlier findings to
       * re-check, and the whole diff as reference. The delta alone would hide
       * how a fix interacts with the rest of the change.
       */
      readonly context: typeof INCREMENTAL_CONTEXT;
    };

/**
 * Chooses incremental or full review. An incremental review is a FOCUSED
 * review, not a smaller one: the reviewer gets the fix delta, the prior
 * findings to re-check and the whole pull request diff. The saving is that it
 * is told where to look and need not re-derive what was already settled.
 *
 * A full review is required for the final review before a merge, for the
 * first review, when history is not linear, after a base merge that overlaps
 * the pull request's files, when there is no usable delta, and every
 * `maxIncrementalStreak` rounds. An unknown fact means full.
 */
export function chooseReviewMode(inputs: ReviewModeInputs): ReviewMode {
  const full = (reason: string): ReviewMode => ({ mode: "full", reason });
  if (inputs.purpose === "gate") return full("final-review");
  const since = inputs.lastReviewedHead;
  if (since === null) return full("first-review");
  if (inputs.lastReviewedIsAncestor !== true) return full("history-not-linear");
  if (inputs.baseMergeOverlaps !== false) return full("base-merge-overlaps");
  if (inputs.deltaTokens === undefined) return full("no-fix-delta");
  if (inputs.deltaTokens >= inputs.fullTokens) return full("delta-not-smaller");
  if (inputs.incrementalStreak >= Math.max(1, inputs.maxIncrementalStreak)) {
    return full("periodic-full-review");
  }
  return { mode: "incremental", since, context: INCREMENTAL_CONTEXT };
}

/**
 * Whether a `pass` verdict can be accepted given what the reviewer was shown.
 * A review whose context was truncated cannot pass unless the reviewer read
 * the omitted files itself: a pass over a partial picture is not a pass.
 */
export function passAllowedWithContext(
  omittedOrCutPaths: readonly string[],
  pathsReadByReviewer: readonly string[],
): { readonly allowed: true } | { readonly allowed: false; readonly unread: readonly string[] } {
  const read = new Set(pathsReadByReviewer.map((path) => path.replaceAll("\\", "/")));
  const unread = omittedOrCutPaths.filter((path) => !read.has(path.replaceAll("\\", "/")));
  return unread.length === 0 ? { allowed: true } : { allowed: false, unread };
}

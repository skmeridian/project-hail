/**
 * Trimming a failing job's log to the part worth a model's attention. The
 * fixer is handed only this, so every dropped line saves tokens; every cut is
 * stated in the text so the reader knows the log is not complete.
 */

/** Limits for {@link trimFailureLog}. */
export interface LogTrimOptions {
  /** Most lines kept. */
  readonly maxLines: number;
  /** Most characters kept per line. */
  readonly maxLineChars: number;
  /** Lines of context kept before the first failure line. */
  readonly contextBefore: number;
  /** Case-insensitive substrings that mark a failure line. */
  readonly markers: readonly string[];
}

/** Defaults for {@link trimFailureLog}: generic failure words used by common build and test tools. */
export const DEFAULT_LOG_TRIM: LogTrimOptions = {
  maxLines: 120,
  maxLineChars: 400,
  contextBefore: 10,
  markers: [
    "error",
    "failed",
    "failure",
    "fatal",
    "not ok",
    "exception",
    "traceback",
    "panic",
    "assert",
    "exit code",
  ],
};

/** A trimmed log. `text` is untrusted data: quote it before it enters a prompt. */
export interface TrimmedLog {
  readonly text: string;
  readonly truncated: boolean;
  /** Lines in the original log. */
  readonly totalLines: number;
  /** Lines of the original that are not in `text`. */
  readonly omittedLines: number;
  /** False when no failure line was found and the tail of the log was kept instead. */
  readonly foundFailure: boolean;
}

// Colour and cursor escape sequences carry no information for a reader.
// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/gu;

function note(count: number): string {
  return `[... ${String(count)} ${count === 1 ? "line" : "lines"} omitted ...]`;
}

/**
 * Cuts a job log down to its failing section.
 *
 * What comes `contextBefore` lines ahead of the first failure line or earlier
 * is dropped. When the rest is still longer than `maxLines`, half of the
 * lines are kept around the first failure and half at the end of the log, and
 * the middle is dropped. With no failure line at all, the last `maxLines`
 * lines are kept.
 *
 * It does not redact: a log for a prompt goes through `failureLogText`.
 *
 * Invariants: accepts `\n` and `\r\n`; the result never exceeds `maxLines`
 * log lines (plus one note per cut) nor `maxLineChars` per line; every cut
 * leaves a note in its place, so a trimmed log never reads as a complete one.
 */
export function trimFailureLog(
  log: string,
  options: LogTrimOptions = DEFAULT_LOG_TRIM,
): TrimmedLog {
  const maxLines = Math.max(1, Math.floor(options.maxLines));
  const maxLineChars = Math.max(1, Math.floor(options.maxLineChars));
  const lines = log.replace(ANSI, "").split(/\r\n|\n|\r/u);
  while (lines.length > 0 && lines[lines.length - 1]?.trim() === "") lines.pop();
  const total = lines.length;

  const markers = options.markers.map((m) => m.toLowerCase()).filter((m) => m !== "");
  const first = lines.findIndex((line) => {
    const lower = line.toLowerCase();
    return markers.some((m) => lower.includes(m));
  });
  const foundFailure = first !== -1;

  let from: number;
  if (foundFailure) {
    from = Math.max(0, first - Math.max(0, options.contextBefore));
  } else {
    from = Math.max(0, total - maxLines);
  }

  // Ranges of original lines to keep, in order.
  const ranges: (readonly [number, number])[] = [];
  if (total - from <= maxLines) {
    ranges.push([from, total]);
  } else {
    const head = Math.ceil(maxLines / 2);
    const tail = maxLines - head;
    ranges.push([from, from + head]);
    if (tail > 0) ranges.push([total - tail, total]);
  }

  const out: string[] = [];
  let cursor = 0;
  let kept = 0;
  let longLineCut = false;
  for (const [start, end] of ranges) {
    if (start > cursor) out.push(note(start - cursor));
    for (const line of lines.slice(start, end)) {
      const chars = Array.from(line);
      if (chars.length > maxLineChars) {
        longLineCut = true;
        out.push(`${chars.slice(0, maxLineChars).join("")} [... line cut ...]`);
      } else {
        out.push(line);
      }
      kept += 1;
    }
    cursor = end;
  }
  if (cursor < total) out.push(note(total - cursor));

  const omittedLines = total - kept;
  return {
    text: out.join("\n"),
    truncated: omittedLines > 0 || longLineCut,
    totalLines: total,
    omittedLines,
    foundFailure,
  };
}

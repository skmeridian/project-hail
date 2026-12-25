import type { WorkSpan } from "../../core/workLog.js";

/**
 * Milliseconds between two times in which a job of the thread was running.
 *
 * Invariants: only the part of a span inside the two times counts; a span
 * without an end runs up to `to`. The answer is NaN when a time cannot be
 * read, and the governor takes that for the limit reached. Pure.
 */
export function workingMs(from: Date, to: Date, spans: readonly WorkSpan[]): number {
  const [start, end] = [from.getTime(), to.getTime()];
  if (Number.isNaN(start) || Number.isNaN(end)) return Number.NaN;
  return spans.reduce((worked, span) => {
    const until = Math.min(end, span.to?.getTime() ?? end);
    return worked + Math.max(0, until - Math.max(start, span.from.getTime()));
  }, 0);
}

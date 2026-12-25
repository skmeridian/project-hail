import type { Pause } from "../../core/waitLog.js";

/**
 * Milliseconds between two times in which the thread was not parked.
 *
 * Invariants: overlapping pauses are counted once; a pause outside the span
 * takes nothing away; a pause with an unreadable time is ignored, so it can
 * only make the answer larger. The answer is NaN when `from` or `to` cannot
 * be read. Pure.
 */
export function workingMs(from: Date, to: Date, pauses: readonly Pause[]): number {
  const [start, end] = [from.getTime(), to.getTime()];
  const spans = pauses
    .map((pause) => [Math.max(start, pause.from.getTime()), Math.min(end, pause.to.getTime())])
    .flatMap(([a, b]) => (a !== undefined && b !== undefined && a < b ? [[a, b] as const] : []))
    .sort(([a], [b]) => a - b);
  let worked = Math.max(0, end - start);
  let reached = start;
  for (const [a, b] of spans) {
    worked -= Math.max(0, b - Math.max(a, reached));
    reached = Math.max(reached, b);
  }
  return worked;
}

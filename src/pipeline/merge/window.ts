import type { MergeFreeze, MergeWindow } from "./types.js";

/** Whether merging is allowed at an instant, and if not, why and until when. */
export type WindowState =
  | { readonly open: true }
  | {
      readonly open: false;
      readonly reason: "freeze" | "outside-window" | "window-invalid";
      /** When to look again; null when no opening could be computed. */
      readonly until: Date | null;
      /** The freeze's label, for the notice. Operator-written. */
      readonly label?: string;
    };

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const TIME = /^([01][0-9]|2[0-3]):([0-5][0-9])$/u;

function minutesOf(time: string): number | null {
  const match = TIME.exec(time);
  return match === null ? null : Number(match[1]) * 60 + Number(match[2]);
}

interface Span {
  readonly start: number;
  readonly end: number;
}

/** The concrete spans of a window that could contain or follow `now`, in epoch milliseconds. */
function spansOf(window: MergeWindow, now: number): Span[] | null {
  const start = minutesOf(window.start);
  const end = minutesOf(window.end);
  const offset = window.utcOffsetMinutes;
  const daysValid = window.days.every((d) => Number.isInteger(d) && d >= 0 && d <= 6);
  if (start === null || end === null || !daysValid || window.days.length === 0) return null;
  if (!Number.isFinite(offset) || Math.abs(offset) > 18 * 60) return null;

  const length = (end > start ? end - start : end + 24 * 60 - start) * MINUTE;
  const localNow = now + offset * MINUTE;
  const localMidnight = Math.floor(localNow / DAY) * DAY;
  const spans: Span[] = [];
  // From yesterday (a window that ran past midnight) to a week ahead.
  for (let day = -1; day <= 7; day += 1) {
    const dayStart = localMidnight + day * DAY;
    if (!window.days.includes(new Date(dayStart).getUTCDay())) continue;
    const from = dayStart + start * MINUTE - offset * MINUTE;
    spans.push({ start: from, end: from + length });
  }
  return spans;
}

/**
 * Whether merging is allowed at `now`.
 *
 * Invariants: a freeze always wins over a window; with no windows configured
 * every time outside a freeze is open; a window that cannot be understood
 * closes merging (fail closed) instead of being ignored; a freeze with an
 * invalid date is treated as in force.
 */
export function evaluateMergeWindow(
  now: Date,
  config: { readonly windows: readonly MergeWindow[]; readonly freezes: readonly MergeFreeze[] },
): WindowState {
  const t = now.getTime();
  for (const freeze of config.freezes) {
    const from = freeze.from.getTime();
    const to = freeze.to.getTime();
    if (Number.isNaN(from) || Number.isNaN(to)) {
      return { open: false, reason: "freeze", until: null, label: freeze.label };
    }
    if (t >= from && t < to) {
      return { open: false, reason: "freeze", until: freeze.to, label: freeze.label };
    }
  }
  if (config.windows.length === 0) return { open: true };

  let next: number | null = null;
  for (const window of config.windows) {
    const spans = spansOf(window, t);
    if (spans === null) return { open: false, reason: "window-invalid", until: null };
    for (const span of spans) {
      if (t >= span.start && t < span.end) return { open: true };
      if (span.start > t && (next === null || span.start < next)) next = span.start;
    }
  }
  return { open: false, reason: "outside-window", until: next === null ? null : new Date(next) };
}

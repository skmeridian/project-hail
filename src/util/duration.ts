/**
 * Durations in configuration are strings such as `90s`, `5m` or `2h`.
 * Parsing is strict so a typo is an error, never a silently different wait.
 */

const UNITS = [
  ["d", 86_400_000],
  ["h", 3_600_000],
  ["m", 60_000],
  ["s", 1_000],
  ["ms", 1],
] as const;

const DURATION_RE = /^([1-9][0-9]*)(ms|s|m|h|d)$/u;

/**
 * Parses a duration into milliseconds, or returns `null` when the text is not
 * a duration. Accepted form: a positive integer without sign or leading zero,
 * directly followed by one unit (`ms`, `s`, `m`, `h`, `d`). No whitespace, no
 * fractions, no combined units, and the result must be a safe integer.
 */
export function tryParseDuration(text: string): number | null {
  const match = DURATION_RE.exec(text);
  if (match === null) return null;
  const unit = UNITS.find(([name]) => name === match[2]);
  if (unit === undefined) return null;
  const ms = Number(match[1]) * unit[1];
  return Number.isSafeInteger(ms) ? ms : null;
}

/**
 * Parses a duration into milliseconds; see {@link tryParseDuration} for the
 * accepted form.
 *
 * @throws {TypeError} if the text is not a valid duration. An invalid
 * duration must stop configuration loading rather than become a default.
 */
export function parseDuration(text: string): number {
  const ms = tryParseDuration(text);
  if (ms === null) {
    throw new TypeError(
      `invalid duration ${JSON.stringify(text)}: expected a positive integer and a unit (ms, s, m, h, d), such as "90s"`,
    );
  }
  return ms;
}

/**
 * Formats milliseconds using the largest unit that divides the value exactly,
 * so `parseDuration(formatDuration(ms)) === ms` for every positive safe
 * integer.
 *
 * Zero is the one value that does not round-trip, on purpose: it formats as
 * `0ms` for display, and the parsers reject `0ms` because a configured
 * duration of zero is always a mistake (a wait that never waits, a timeout
 * that always fires). Do not feed formatted output back into configuration
 * without handling zero.
 *
 * @throws {TypeError} if `ms` is negative or not a safe integer.
 */
export function formatDuration(ms: number): string {
  if (!Number.isSafeInteger(ms) || ms < 0) {
    throw new TypeError(`invalid duration ${String(ms)}: expected a non-negative integer`);
  }
  if (ms === 0) return "0ms";
  for (const [name, size] of UNITS) {
    if (ms % size === 0) return `${String(ms / size)}${name}`;
  }
  return `${String(ms)}ms`;
}

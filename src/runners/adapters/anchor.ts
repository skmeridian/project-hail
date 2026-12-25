/**
 * Anchoring for the failure patterns of the bundled adapters.
 *
 * A failure class can pause a runner for hours, so a pattern must match the
 * CLI's own error line and nothing else. Text an agent produced (a quoted
 * log line, a sentence about rate limits) can end up in the scanned streams;
 * what it cannot easily do is start a line the way the CLI's own messages
 * do. Every bundled pattern therefore begins at the start of a line, and
 * the only text allowed before the phrase is the fixed shape below. There is
 * no free prefix: a line that starts with anything else does not match.
 */

/**
 * A log timestamp: an optional ISO date, a time of day, optional fractional
 * seconds and an optional zone, optionally in square brackets. Examples:
 * `12:00:00`, `[2026-12-24 12:00:00.123]`, `2026-12-24T12:00:00Z`.
 */
const TIMESTAMP =
  "\\[?(?:\\d{4}-\\d{2}-\\d{2}[T ])?\\d{2}:\\d{2}:\\d{2}(?:[.,]\\d{1,9})?(?:Z|[+-]\\d{2}:?\\d{2})?\\]?";

/**
 * A severity label: `[error]`, `[error]:`, `error:`, `API Error:`, and the
 * same with `fatal`, `warn` or `warning` (matching ignores letter case).
 */
const LEVEL = "(?:\\[(?:error|fatal|warn|warning)\\]:?|(?:(?:api )?error|fatal|warn|warning):)";

/**
 * The start of a line the CLI printed itself: the line start, then at most
 * one timestamp and at most one severity label, each followed by a single
 * space. Nothing else may precede the phrase: no free text, no decoration.
 * A CLI that colours its output must be run with colour off.
 */
export const LINE_START = `^(?:${TIMESTAMP} )?(?:${LEVEL} )?`;

/**
 * A pattern that matches only when one of `phrases` begins a line (after
 * {@link LINE_START}). The phrases are regular-expression sources.
 */
export function atLineStart(...phrases: readonly string[]): string {
  return `${LINE_START}(?:${phrases.join("|")})`;
}

/**
 * A complete, anchored pattern for an error the CLI reports as an HTTP
 * status followed by the provider's JSON error body. The line must start
 * (after {@link LINE_START}) with the status, optionally introduced by
 * `status`, `status code` or `unexpected status`, then at most a short
 * reason phrase of letters, then the JSON body, in which `code` appears as a
 * quoted string. A status or a code in the middle of a sentence matches
 * nothing.
 */
export function afterStatus(code: string): string {
  return (
    `${LINE_START}(?:(?:unexpected )?status(?: code)?:? )?\\d{3}(?: [a-z][a-z ]{0,30})?:? ` +
    `\\{[^\\n]{0,200}"(?:${code})"`
  );
}

/**
 * Joins complete anchored patterns ({@link atLineStart}, {@link afterStatus})
 * into one that matches when any of them does. Each part keeps its own
 * anchor, so every alternative still begins at the start of a line.
 */
export function anyOf(...patterns: readonly string[]): string {
  return patterns.join("|");
}

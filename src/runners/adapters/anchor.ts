/**
 * Anchoring for the failure patterns of the bundled adapters.
 *
 * A failure class can pause a runner for hours, so a pattern must match the
 * CLI's own error line and nothing else. Text an agent produced (a quoted
 * log line, a sentence about rate limits) can end up in the scanned streams;
 * what it cannot easily do is start a line the way the CLI's own messages
 * do. Every bundled pattern therefore begins at the start of a line.
 */

/**
 * The start of a line the CLI printed itself: the line start, at most a few
 * characters of decoration that are not letters (a bracket, a timestamp, a
 * colour code), and at most one short error label such as `Error: `.
 */
export const LINE_START =
  "^[^a-z\\n]{0,16}(?:(?:(?:api )?error|fatal|failed|warning)[^:\\n]{0,24}: {0,2})?";

/**
 * A pattern that matches only when one of `phrases` begins a line (after
 * {@link LINE_START}). The phrases are regular-expression sources.
 */
export function atLineStart(...phrases: readonly string[]): string {
  return `${LINE_START}(?:${phrases.join("|")})`;
}

/**
 * A phrase for an error the CLI reports as an HTTP status followed by the
 * provider's error body: the status begins the message and `code` follows on
 * the same line within a bounded distance.
 */
export function afterStatus(code: string): string {
  return `(?:[a-z ]{0,24}status(?: code)?[: ]{1,2})?\\d{3}\\b[^\\n]{0,120}(?:${code})`;
}

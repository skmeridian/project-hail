/** Keeping the end of a log within a byte limit, for the adapters that read failure output. */

/** The first line of a log whose beginning was dropped. */
export const LOG_CUT_NOTE = "[earlier output truncated]\n";

/**
 * The end of a text that is known to start in the middle of a log.
 *
 * Invariant: it starts at a line start. The first line of a cut log is
 * dropped, because half a line can hold half a credential, which no later
 * redaction would recognise.
 */
export function fromFirstLine(cut: string): string {
  const end = cut.search(/[\r\n]/u);
  return `${LOG_CUT_NOTE}${end === -1 ? "" : cut.slice(end).replace(/^(?:\r\n|\r|\n)/u, "")}`;
}

/** The last `maxBytes` bytes of a text, from a line start, with a note when something was dropped. */
export function tailBytes(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= maxBytes) return text;
  const room = Math.max(0, maxBytes - Buffer.byteLength(LOG_CUT_NOTE));
  // A cut inside a character leaves replacement characters in the partial line, which goes anyway.
  return fromFirstLine(bytes.subarray(bytes.length - room).toString("utf8"));
}

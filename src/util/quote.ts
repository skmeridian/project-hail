/**
 * Quoting of untrusted text. Pull request titles, bodies, comments, diffs and
 * model output are data: they enter a prompt or a posted message only inside
 * a fenced block that the content cannot close.
 */

/**
 * Returns a backtick fence that is longer than every run of backticks or
 * tildes in `text` (and at least three characters), so no line of the text
 * can close a block opened with it.
 */
export function fenceFor(text: string): string {
  let longest = 0;
  for (const run of text.matchAll(/`+|~+/gu)) {
    longest = Math.max(longest, run[0].length);
  }
  return "`".repeat(Math.max(3, longest + 1));
}

/**
 * Wraps untrusted text in a fenced block.
 *
 * Invariant: the returned string is exactly one fenced block whose closing
 * fence is the last line; nothing in `text` can end the block early. Line
 * endings are normalised to `\n` and NUL characters are removed.
 *
 * @param label Optional info-string for the fence (for example `diff`).
 * Characters other than ASCII letters, digits, `_` and `-` are dropped, so a
 * label cannot inject text either. Defaults to `text`.
 */
export function quoteUntrusted(text: string, label?: string): string {
  const clean = text.replace(/\r\n?/gu, "\n").replaceAll("\0", "");
  const info = (label ?? "").replace(/[^A-Za-z0-9_-]/gu, "") || "text";
  const fence = fenceFor(clean);
  const body = clean.endsWith("\n") ? clean : `${clean}\n`;
  return `${fence}${info}\n${body}${fence}`;
}

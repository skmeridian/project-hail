/**
 * Command tags are plain-text commands in comments, such as `bot:fix`.
 * Comments exist on every code host, so tags are the portable command
 * mechanism. A tag counts only when it opens a line of prose.
 */

interface Line {
  readonly text: string;
  /** The line terminator that followed the text; empty for the last line. */
  readonly eol: string;
  /** True for fence delimiter lines and everything between them. */
  readonly fenced: boolean;
}

const FENCE_OPEN = /^[ \t]*(`{3,}|~{3,})/u;

/** Splits text into lines (LF, CRLF or CR) and marks fenced code blocks. */
function scanLines(text: string): Line[] {
  const pieces = text.split(/(\r\n|\r|\n)/u);
  const lines: Line[] = [];
  let fence: string | null = null;
  for (let i = 0; i < pieces.length; i += 2) {
    const line = pieces[i] ?? "";
    const eol = pieces[i + 1] ?? "";
    const run = FENCE_OPEN.exec(line)?.[1];
    if (fence === null) {
      if (run !== undefined) fence = run;
      lines.push({ text: line, eol, fenced: run !== undefined });
      continue;
    }
    const closes =
      run !== undefined &&
      run.startsWith(fence.charAt(0)) &&
      run.length >= fence.length &&
      line.trim() === run;
    if (closes) fence = null;
    lines.push({ text: line, eol, fenced: true });
  }
  return lines;
}

function lineStartsWithTag(line: string, tag: string): boolean {
  const trimmed = line.trimStart();
  if (trimmed.startsWith(">")) return false;
  if (!trimmed.startsWith(tag)) return false;
  const next = trimmed.charAt(tag.length);
  return next === "" || /\s/u.test(next);
}

/**
 * True when `body` issues the command `tag`: some line, after trimming
 * leading whitespace, starts with the tag, is not a `>` quote, and the tag
 * ends the line or is followed by whitespace.
 *
 * A tag mentioned mid-sentence, quoted from someone else, inside a fenced
 * code block, or as a prefix of a longer word is not a command. Matching is
 * case-sensitive and accepts `\n` and `\r\n` text. An empty tag never matches.
 */
export function mentionsTag(body: string, tag: string): boolean {
  if (tag === "" || /\s/u.test(tag)) return false;
  return scanLines(body).some((line) => !line.fenced && lineStartsWithTag(line.text, tag));
}

/**
 * Rewrites text the host is about to post (model output in particular) so
 * that no line issues any of `tags`: a tag that opens a line is wrapped in
 * backticks. Line endings and all other text are kept.
 *
 * Invariant: `mentionsTag(defangTags(text, tags), tag)` is false for every
 * tag in `tags`.
 */
export function defangTags(text: string, tags: readonly string[]): string {
  const active = tags.filter((tag) => tag !== "" && !/\s/u.test(tag));
  if (active.length === 0) return text;
  return scanLines(text)
    .map((line) => {
      if (line.fenced) return line.text + line.eol;
      const hit = active
        .filter((tag) => lineStartsWithTag(line.text, tag))
        .reduce<string | null>(
          (best, tag) => (best === null || tag.length > best.length ? tag : best),
          null,
        );
      if (hit === null) return line.text + line.eol;
      const indent = line.text.length - line.text.trimStart().length;
      const rest = line.text.slice(indent + hit.length);
      return `${line.text.slice(0, indent)}\`${hit}\`${rest}${line.eol}`;
    })
    .join("");
}

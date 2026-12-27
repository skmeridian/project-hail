/**
 * Command tags are plain-text commands in comments, such as `bot:fix`.
 * Comments exist on every code host, so tags are the portable command
 * mechanism. A tag counts only when it opens a line that renders as prose:
 * text that renders as code, as a quote or not at all is never a command.
 *
 * The block structure follows CommonMark closely enough to decide that one
 * question. Where the two could differ, the scanner errs towards "not a
 * command", because a command that silently fails is visible to its author
 * and a command nobody typed is not.
 */

/**
 * Why the start of a line is not prose: a fenced code line or fence
 * delimiter, a quote (or a paragraph line continuing one), an indented line,
 * the inside of an HTML comment opened on an earlier line, or the inside of
 * an inline code span that began on an earlier line.
 */
export type InertReason = "fence" | "quote" | "indent" | "comment" | "code-span";

/** One line of scanned text, as {@link scanProse} reports it. */
export interface ScannedLine {
  readonly text: string;
  /** The line terminator that followed the text; empty for the last line. */
  readonly eol: string;
  /** True when the start of the line is not prose. See {@link InertReason}. */
  readonly inert: boolean;
  /** Why the line is inert; null for a prose line. */
  readonly reason: InertReason | null;
}

type Line = ScannedLine;

interface Fence {
  readonly char: string;
  readonly length: number;
  /** Content column of the list item that holds the fence; 0 outside a list. */
  readonly base: number;
}

// With `s`: U+2028 is part of the info string, and `.` alone would stop at it.
const FENCE_RUN = /^(`{3,}|~{3,})(.*)$/su;
const LIST_MARKER = /^(?:[-+*]|\d{1,9}[.)])(?:[ \t]+|$)/u;
const QUOTE_PREFIX = /^(?:[ \t]*>)+[ \t]*/u;
const COMMENT_OPEN = "<!--";
const COMMENT_CLOSE = "-->";

/** Width of the leading white space in columns, with tab stops every four. */
function indentOf(line: string): number {
  let column = 0;
  for (const char of line) {
    if (char === " ") column += 1;
    else if (char === "\t") column += 4 - (column % 4);
    else break;
  }
  return column;
}

function stripIndent(line: string): string {
  return line.replace(/^[ \t]+/u, "");
}

/** The fence a line would open, given the line without its indentation. */
function fenceOpener(rest: string, base: number): Fence | null {
  const match = FENCE_RUN.exec(rest);
  if (match === null) return null;
  const run = match[1] ?? "";
  const info = match[2] ?? "";
  // A backtick fence whose info string holds a backtick is inline code.
  if (run.startsWith("`") && info.includes("`")) return null;
  return { char: run.charAt(0), length: run.length, base };
}

function closesFence(rest: string, indent: number, fence: Fence): boolean {
  // CommonMark: a closing fence is indented at most three columns.
  if (indent - fence.base > 3) return false;
  const match = FENCE_RUN.exec(rest);
  if (match === null) return false;
  const run = match[1] ?? "";
  return (
    run.startsWith(fence.char) && run.length >= fence.length && /^[ \t]*$/u.test(match[2] ?? "")
  );
}

/** Half-open ranges of `text` that are inline code spans, delimiters included. */
function codeSpans(text: string): [number, number][] {
  const runs = [...text.matchAll(/`+/gu)].map((match) => ({
    start: match.index,
    end: match.index + match[0].length,
  }));
  // For each run, the next one of the same width, found from the end so that the work stays linear.
  const closers: (number | undefined)[] = [];
  const nextOfWidth = new Map<number, number>();
  for (let at = runs.length - 1; at >= 0; at -= 1) {
    const run = runs[at];
    if (run === undefined) continue;
    closers[at] = nextOfWidth.get(run.end - run.start);
    nextOfWidth.set(run.end - run.start, at);
  }
  const spans: [number, number][] = [];
  let i = 0;
  while (i < runs.length) {
    const open = runs[i];
    if (open === undefined) break;
    const close = closers[i];
    if (close === undefined) {
      i += 1;
      continue;
    }
    spans.push([open.start, runs[close]?.end ?? open.end]);
    i = close + 1;
  }
  return spans;
}

/**
 * Looks up the span that holds a position, or null. Spans are in order and
 * apart. Invariant: positions are asked in ascending order, so that all the
 * lookups together pass over the spans once.
 */
function spanLookup(spans: readonly [number, number][]): (at: number) => [number, number] | null {
  let i = 0;
  return (at) => {
    for (let span = spans[i]; span !== undefined; span = spans[(i += 1)]) {
      if (at < span[1]) return at >= span[0] ? span : null;
    }
    return null;
  };
}

/** True when the line opens an HTML comment, outside inline code, that it does not close. */
function leavesCommentOpen(text: string): boolean {
  const spanAt = spanLookup(codeSpans(text));
  let from = 0;
  for (;;) {
    const open = text.indexOf(COMMENT_OPEN, from);
    if (open === -1) return false;
    from = open + COMMENT_OPEN.length;
    if (spanAt(open) !== null) continue;
    const close = text.indexOf(COMMENT_CLOSE, from);
    if (close === -1) return true;
    from = close + COMMENT_CLOSE.length;
  }
}

/**
 * Splits text into lines (LF, CRLF or CR) and marks every line whose start
 * does not render as prose.
 */
function scanLines(text: string): Line[] {
  const pieces = text.split(/(\r\n|\r|\n)/u);
  const texts: string[] = [];
  const eols: string[] = [];
  for (let i = 0; i < pieces.length; i += 2) {
    texts.push(pieces[i] ?? "");
    eols.push(pieces[i + 1] ?? "");
  }

  const inert = texts.map((): InertReason | null => null);
  /** Runs of consecutive prose lines; a code span cannot cross between them. */
  const paragraphs: number[][] = [];
  let paragraph: number[] | null = null;
  let fence: Fence | null = null;
  let quoteFence: Fence | null = null;
  let quoteParagraph = false;
  let inComment = false;
  let list: number | null = null;

  const endParagraph = (): void => {
    paragraph = null;
  };

  texts.forEach((line, at) => {
    const indent = indentOf(line);
    const rest = stripIndent(line);
    const blank = rest === "";

    if (fence !== null) {
      // Leaving the list item that holds the fence ends the fence.
      if (!blank && indent < fence.base) {
        fence = null;
      } else {
        if (closesFence(rest, indent, fence)) fence = null;
        inert[at] = "fence";
        return;
      }
    }

    if (inComment) {
      inert[at] = "comment";
      if (line.includes(COMMENT_CLOSE)) inComment = false;
      return;
    }

    if (blank) {
      endParagraph();
      quoteParagraph = false;
      quoteFence = null;
      return;
    }

    if (indent <= 3 && rest.startsWith(">")) {
      inert[at] = "quote";
      endParagraph();
      const content = line.replace(QUOTE_PREFIX, "");
      if (quoteFence !== null) {
        if (closesFence(content, 0, quoteFence)) quoteFence = null;
        quoteParagraph = false;
      } else {
        quoteFence = fenceOpener(content, 0);
        quoteParagraph = quoteFence === null && content !== "";
      }
      return;
    }
    quoteFence = null;

    const marker = indent <= 3 || list !== null ? LIST_MARKER.exec(rest) : null;
    let body = rest;
    let bodyIndent = indent;
    if (marker !== null) {
      const padding = indentOf(marker[0].replace(/^[^ \t]+/u, ""));
      const markerWidth = marker[0].trimEnd().length;
      list = indent + markerWidth + (padding >= 1 && padding <= 4 ? padding : 1);
      body = rest.slice(marker[0].length);
      bodyIndent = list;
      quoteParagraph = false;
      endParagraph();
    } else if (list !== null && indent < list) {
      list = null;
    }

    const base = list !== null && bodyIndent >= list ? list : 0;
    const opener = bodyIndent - base <= 3 ? fenceOpener(body, base) : null;
    if (opener !== null) {
      fence = opener;
      inert[at] = "fence";
      quoteParagraph = false;
      endParagraph();
      return;
    }

    // A paragraph line directly after a quoted paragraph continues the quote.
    if (quoteParagraph && marker === null) {
      inert[at] = "quote";
      return;
    }

    // Four or more columns: indented code, or a continuation; never a command.
    if (indent >= 4) inert[at] = "indent";

    if (paragraph === null) {
      paragraph = [];
      paragraphs.push(paragraph);
    }
    paragraph.push(at);

    if (leavesCommentOpen(line)) {
      inComment = true;
      endParagraph();
    }
  });

  for (const members of paragraphs) {
    const starts: number[] = [];
    let joined = "";
    for (const at of members) {
      const line = texts[at] ?? "";
      starts.push(joined.length + (line.length - stripIndent(line).length));
      joined += `${line}\n`;
    }
    const spanAt = spanLookup(codeSpans(joined));
    members.forEach((at, i) => {
      const start = starts[i] ?? 0;
      // Strictly inside: a line that itself opens with the delimiter is not a tag anyway.
      const span = spanAt(start);
      if (span !== null && start > span[0]) inert[at] ??= "code-span";
    });
  }

  return texts.map((line, at) => {
    const reason = inert[at] ?? null;
    return { text: line, eol: eols[at] ?? "", inert: reason !== null, reason };
  });
}

/**
 * Scans text line by line and says, for each line, whether its start renders
 * as prose and, when it does not, why.
 *
 * Invariant: this is the one scanner. Every reader that decides whether text
 * is an instruction (a command tag, a `Spec:` line) or a marker goes through
 * it, so two readers can never disagree about what is code, a quote or a
 * comment. {@link mentionsTag} and {@link defangTags} use the same scan.
 */
export function scanProse(text: string): readonly ScannedLine[] {
  return scanLines(text);
}

/** Line prefix of an instruction line in a pull request body, unless a caller sets another. */
export const INSTRUCTION_PREFIX = "Spec:";

/** True when some line of `body` that renders as prose starts with `prefix`, after any indentation. */
export function hasInstructionLine(body: string, prefix: string = INSTRUCTION_PREFIX): boolean {
  return (
    body.includes(prefix) &&
    scanProse(body).some((line) => !line.inert && line.text.trimStart().startsWith(prefix))
  );
}

function lineStartsWithTag(line: string, tag: string): boolean {
  const trimmed = line.trimStart();
  if (!trimmed.startsWith(tag)) return false;
  const next = trimmed.charAt(tag.length);
  return next === "" || /\s/u.test(next);
}

/**
 * True when the line begins for every reader. A lone `\r`, U+2028 and U+2029
 * break the line for some and stand in the middle of one for others, for
 * example inside a title that somebody repeats.
 *
 * Invariant: what grants something is read narrowly, what stops something is
 * read widely. A command and an instruction line must begin surely; a hold,
 * and a tag that Hail takes out of action before it posts a text, count at
 * every line {@link scanProse} reports.
 */
export function surelyBegins(
  { text }: ScannedLine,
  at: number,
  all: readonly ScannedLine[],
): boolean {
  return all[at - 1]?.eol !== "\r" && !/^\s*[\u2028\u2029]/u.test(text);
}

function usableTag(tag: string): boolean {
  return tag !== "" && !/[\s`]/u.test(tag);
}

/**
 * True when `body` issues the command `tag`: some line that renders as
 * prose starts, after at most three columns of indentation, with the tag,
 * and the tag ends the line or is followed by white space.
 *
 * Invariant: a tag that a reader would see as code, as a quote, or not see
 * at all is never a command. That covers:
 * - fenced code blocks (backtick or tilde; a longer fence holds shorter
 *   ones; a closing fence is indented at most three columns, so a
 *   deeper-indented "fence" does not close the block; an unclosed fence runs
 *   to the end of the text);
 * - indented lines (four or more columns, a tab counting to the next
 *   multiple of four);
 * - inline code spans, including one that began on an earlier line of the
 *   same paragraph;
 * - `>` quotes and the paragraph lines that directly continue one;
 * - HTML comments (an unclosed comment runs to the end of the text).
 *
 * A tag mentioned mid-sentence or as a prefix of a longer word is not a
 * command either, and neither is one that only a lone `\r`, U+2028 or U+2029
 * puts at the beginning of a line ({@link surelyBegins}). Matching is
 * case-sensitive. An empty tag, or one holding white space or a backtick,
 * never matches.
 */
export function mentionsTag(body: string, tag: string): boolean {
  if (!usableTag(tag)) return false;
  return scanLines(body)
    .filter(surelyBegins)
    .some((line) => !line.inert && lineStartsWithTag(line.text, tag));
}

/**
 * The word after `tag` on each line that issues it (see {@link mentionsTag}),
 * without the lines on which the tag stands alone. The words are what their
 * author typed: data to compare, never a path, a query or an instruction.
 */
export function wordsAfterTag(body: string, tag: string): string[] {
  if (!usableTag(tag)) return [];
  return scanLines(body)
    .filter(surelyBegins)
    .filter((line) => !line.inert && lineStartsWithTag(line.text, tag))
    .map((line) => line.text.trimStart().slice(tag.length).trim().split(/\s+/u)[0] ?? "")
    .filter((word) => word !== "");
}

/**
 * The rest of each line that issues `tag` (see {@link mentionsTag}), without
 * the lines on which the tag stands alone. The text is what its author typed.
 */
export function restAfterTag(body: string, tag: string): string[] {
  if (!usableTag(tag)) return [];
  return scanLines(body)
    .filter(surelyBegins)
    .filter((line) => !line.inert && lineStartsWithTag(line.text, tag))
    .map((line) => line.text.trimStart().slice(tag.length).trim())
    .filter((rest) => rest !== "");
}

function defangOnce(text: string, tags: readonly string[]): string {
  return scanLines(text)
    .map((line) => {
      if (line.inert) return line.text + line.eol;
      const hit = tags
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

/**
 * Rewrites text the host is about to post (model output in particular) so
 * that no line issues any of `tags`: a tag that opens a prose line is
 * wrapped in backticks. Line endings and all other text are kept.
 *
 * Invariant: `mentionsTag(defangTags(text, tags), tag)` is false for every
 * tag in `tags`. Adding backticks can change how later code spans pair up,
 * so the rewrite repeats until no command is left; each pass wraps at least
 * one more line, so it ends within one pass per line.
 */
export function defangTags(text: string, tags: readonly string[]): string {
  const active = tags.filter(usableTag);
  if (active.length === 0) return text;
  let current = text;
  for (;;) {
    const next = defangOnce(current, active);
    if (next === current) return current;
    current = next;
  }
}

/**
 * White space and the marks that format a line, each perhaps repeated: `\s*`, `\*\*`, `[*_]{0,2}`.
 * `>` is not among them, because it begins a quote.
 */
const MARK = /(?:\\s|\\[*_#~`:"-]| |[_#~`:"-]|\p{Extended_Pictographic}|\uFE0F)/u.source;
const MARK_CLASS = /\[(?:\\s|\\[*_#~`:"-]|[ *_#~`:"])+\]/u.source;
const REPEAT = /(?:[*+?]|\{\d+(?:,\d*)?\})?/u.source;
const LEADING_MARKS = new RegExp(`^\\^(?:(?:${MARK}|${MARK_CLASS})${REPEAT})*`, "u");

/**
 * What ends a word in a pattern: a literal character that is no letter or digit, white space, `\b`
 * or the end. It is not optional, because `^Re\s*.*` would leave the word open.
 */
const WORD_END = /(?:$|\\(?:[bsW]|[^\p{L}\p{N}])|[^\p{L}\p{N}\\[\](){}.*+?|^])(?![*?{])/u.source;
/** A whole word, letter for letter: nothing in it is optional, repeated or left open. */
const WHOLE_WORD = new RegExp(`^\\p{L}{2,}${WORD_END}`, "u");
const ENDS_WORD = new RegExp(`^${WORD_END}`, "u");
const LETTERS = /^\p{L}{2,}$/u;

/** The alternatives of a valid pattern outside every group, and where the first unopened `)` stands (or the end). */
function alternativesOf(source: string): { readonly parts: string[]; readonly end: number } {
  const parts: string[] = [];
  let depth = 0;
  let inClass = false;
  let from = 0;
  let i = 0;
  for (; i < source.length; i += 1) {
    const char = source[i];
    if (char === "\\") i += 1;
    else if (inClass) inClass = char !== "]";
    else if (char === "[") inClass = true;
    else if (char === "(") depth += 1;
    else if (char === ")" && depth === 0) break;
    else if (char === ")") depth -= 1;
    else if (char === "|" && depth === 0) {
      parts.push(source.slice(from, i));
      from = i + 1;
    }
  }
  parts.push(source.slice(from, i));
  return { parts, end: i };
}

/**
 * Whether a valid regular expression, used with the multi-line flag, can match
 * only a line that begins with certain words. Pure.
 *
 * Invariant: true only for `^`, then white space or formatting marks if any,
 * then at least one whole word: `^Re.*` names none. A choice of words stands
 * in one group, `^(?:Reviewed|Checked) commit`, and each choice begins with
 * a whole word. Everything else is refused, so nothing between `^` and the
 * words can match arbitrary text and undo the anchor. What comes after the
 * words is not judged: it can reach later lines, so whoever uses the pattern
 * matches one line at a time.
 */
export function isLineAnchored(source: string): boolean {
  const marks = LEADING_MARKS.exec(source)?.[0];
  if (marks === undefined || alternativesOf(source).parts.length > 1) return false;
  const rest = source.slice(marks.length);
  if (!rest.startsWith("(?:")) return WHOLE_WORD.test(rest);
  const group = rest.slice(3);
  const { parts, end } = alternativesOf(group);
  const after = group.slice(end + 1);
  if (/^[*?{]/u.test(after)) return false;
  return parts.every((part) =>
    LETTERS.test(part) ? ENDS_WORD.test(after) : WHOLE_WORD.test(part),
  );
}

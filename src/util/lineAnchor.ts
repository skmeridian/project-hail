/**
 * White space and the marks that format a line, each perhaps repeated: `\s*`, `\*\*`, `[*_]{0,2}`.
 * `>` is not among them, because it begins a quote.
 */
const MARK = /(?:\\s|\\[*_#~`:"-]| |[_#~`:"-]|\p{Extended_Pictographic}|\uFE0F)/u.source;
const MARK_CLASS = /\[(?:\\s|\\[*_#~`:"-]|[ *_#~`:"])+\]/u.source;
const REPEAT = /(?:[*+?]|\{\d+(?:,\d*)?\})?/u.source;
const LEADING_MARKS = new RegExp(`^\\^(?:(?:${MARK}|${MARK_CLASS})${REPEAT})*`, "u");

/** Two letters that have to be there: none of them is optional or repeated. */
const LITERAL_WORD = /^\p{L}{2}(?![*?{])/u;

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
 * then literal letters. A choice of words stands in one group,
 * `^(?:Reviewed|Checked) commit`, and each choice begins with letters.
 * Everything else is refused, so nothing between `^` and the words can match
 * arbitrary text and undo the anchor.
 */
export function isLineAnchored(source: string): boolean {
  const marks = LEADING_MARKS.exec(source)?.[0];
  if (marks === undefined || alternativesOf(source).parts.length > 1) return false;
  const rest = source.slice(marks.length);
  if (!rest.startsWith("(?:")) return LITERAL_WORD.test(rest);
  const group = rest.slice(3);
  const { parts, end } = alternativesOf(group);
  return parts.every((part) => LITERAL_WORD.test(part)) && !/^[*?{]/u.test(group.slice(end + 1));
}

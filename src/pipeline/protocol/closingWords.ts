/**
 * Defuses closing keywords in text the builder wrote, so a code host does not
 * close an issue from a commit message or a summary. Pure. The host runs this
 * before it keeps either. Nothing calls it yet.
 *
 * A keyword is `close`, `closes`, `closed`, `fix`, `fixes`, `fixed`, `resolve`,
 * `resolves` or `resolved`, then an issue reference: `#12`, `owner/repo#12`,
 * or a URL whose path contains `/issues/12`. Negation does not save it:
 * "does not close #12" still has the keyword. A line break ends the phrase.
 */

const ZERO_WIDTH_SPACE = "\u200B";

/**
 * The keyword only, when what follows it on the same line is an issue
 * reference. An optional `<` or `(` may open a URL. The gap after the keyword
 * is a colon, spaces or tabs, then up to 200 characters that are not spaces
 * (an owner, a repository or a URL). `\r` is not whitespace here and is never
 * consumed.
 */
const CLOSING_KEYWORD =
  /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)(?=:?[ \t]*[<(]?(?:[\w./:-]{0,200})?(?:#|\/issues\/)[0-9]+\b)/giu;

/**
 * Inserts a zero-width space after each closing keyword that names an issue.
 *
 * Invariant: removing those spaces yields the original text, so line endings
 * (`\n`, `\r\n` and `\r`) stay as they were. A second run changes nothing,
 * because the space breaks the phrase.
 */
export function cleanClosingWords(text: string): string {
  return text.replace(CLOSING_KEYWORD, (keyword) => `${keyword}${ZERO_WIDTH_SPACE}`);
}

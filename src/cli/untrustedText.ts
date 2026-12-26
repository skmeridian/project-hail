/** Put before every line that holds text of an agent or of a comment. No line of Hail's own begins with it. */
export const QUOTE = "  | ";

/** Columns of a quoted line, the mark included. A terminal of the usual width breaks no such line. */
const COLUMNS = 80;

const INVISIBLE = /[\p{C}\p{Zl}\p{Zp}]/gu;
const code = (character: string): string => {
  const hex = (character.codePointAt(0) ?? 0).toString(16);
  return hex.length > 4 ? `\\u{${hex}}` : `\\u${hex.padStart(4, "0")}`;
};

/**
 * Untrusted text as part of one line: every control, direction and other
 * invisible character is shown as its code, so it can neither steer the
 * terminal nor hide. Pure.
 */
export function visible(text: string): string {
  return text.replace(INVISIBLE, code);
}

/** Columns a character may take. Two for whatever is not a plain Western letter: too many is harmless. */
const width = (character: string): number => ((character.codePointAt(0) ?? 0) > 0x2af ? 2 : 1);

/** Breaks one line where a terminal would, at a space when one is near. Nothing is left out but that space. */
function fold(line: string, columns: number): string[] {
  const lines: string[] = [];
  let current = "";
  let used = 0;
  for (const character of line) {
    if (used + width(character) > columns) {
      const space = current.lastIndexOf(" ");
      const near = space > current.length / 2;
      lines.push(near ? current.slice(0, space) : current);
      current = near ? current.slice(space + 1) : "";
      used = [...current].reduce((sum, one) => sum + width(one), 0);
    }
    current += character;
    used += width(character);
  }
  return [...lines, current];
}

/**
 * Untrusted text as whole lines, each behind {@link QUOTE}. Pure.
 *
 * Invariants: nothing is cut; and no line is so long that a terminal of 80
 * columns continues it at its left edge, where it could pass for a line of
 * Hail's own.
 */
export function quoted(text: string): string[] {
  return text
    .replace(/(?:\r?\n)+$/u, "")
    .split(/\r\n|\r|\n/u)
    .map((line) => visible(line.replaceAll("\t", "    ")))
    .flatMap((line) => fold(line, COLUMNS - QUOTE.length))
    .map((line) => `${QUOTE}${line}`.trimEnd());
}

/**
 * A document for `--json`: what {@link visible} would show as a code is
 * escaped, so that it does nothing in a terminal and a parser still reads the
 * same value. Pure.
 */
export function safeJson(value: unknown): string {
  return JSON.stringify(value, null, 2).replace(/(?!\n)[\p{C}\p{Zl}\p{Zp}]/gu, (character) =>
    // By UTF-16 unit: JSON writes a character outside the basic plane as two escapes.
    character
      .split("")
      .map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`)
      .join(""),
  );
}

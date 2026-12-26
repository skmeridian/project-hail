import { scanProse } from "./tags.js";

/** One place in a text that asks for a hold. */
export interface HoldMark {
  /** What the writer gave as the reason, or "". Untrusted text. */
  readonly reason: string;
  /** The line it stands on, counted from 1. */
  readonly line: number;
}

/** Most marks read from one text, and most characters looked at behind a tag. */
const MAX_MARKS = 100;
const MAX_REST = 1_000;

/** What may stand before the tag: spaces, list markers, task boxes, emphasis, a heading, backticks. */
const LEAD = /^(?:\d{1,9}[.)]\s|\[[ xX]\]\s|[\s*_~`#+-])*/u;
/** What makes the tag the beginning of a longer word. */
const GOES_ON = /^[-_]*[\p{L}\p{N}\p{M}]/u;
/** Punctuation and emphasis between the tag and the reason. */
const JOINT = /^[\s.,:;!*_~`–—-]+/u;
const QUOTED = /^(?:reason\s*=\s*)?"([^"]*)"/iu;

/** The text behind the tag when `text` starts with it as a whole word, else null. */
function behindTag(text: string, tag: string): string | null {
  if (text.slice(0, tag.length).toLowerCase() !== tag.toLowerCase()) return null;
  const rest = text.slice(tag.length, tag.length + MAX_REST);
  return GOES_ON.test(rest) ? null : rest;
}

function reasonOf(rest: string): string {
  const said = rest.replace(JOINT, "");
  return QUOTED.exec(said)?.[1] ?? said.trim();
}

/** The reason of a line that starts with the tag, else null. */
function plainReason(line: string, tag: string): string | null {
  const lead = LEAD.exec(line)?.[0] ?? "";
  const rest = behindTag(line.slice(lead.length), tag);
  return rest === null ? null : reasonOf(rest);
}

/** The reasons of the hidden markers on a line. A comment that does not end on the line counts too. */
function hiddenReasons(line: string, tag: string): string[] {
  const reasons: string[] = [];
  let end = 0;
  for (
    let at = line.indexOf("<!--");
    at !== -1 && reasons.length < MAX_MARKS;
    at = line.indexOf("<!--", at + 4)
  ) {
    if (end < at + 4) end = line.indexOf("-->", at + 4);
    if (end === -1) end = line.length;
    const inside = line.slice(at + 4, end).trimStart();
    const rest = behindTag(inside, tag);
    if (rest !== null) reasons.push(reasonOf(rest));
  }
  return reasons;
}

/**
 * Words that hold whatever `commands.hold` says: the first in a comment, the
 * second in a comment and in the description. A hold only stops, so a word
 * that people know from the documentation or from another bot is never missed.
 * Only `commands.default_hold_words: false` switches them off.
 * The word that lifts a hold has no such second form.
 */
export const COMMENT_HOLD_WORD = "bot:hold";
export const DEFAULT_HOLD_WORD = "bot:hold-merge";

/**
 * The words that hold in a description, the configured one first. The default
 * word holds after a rename too, unless `withDefault` is false.
 */
export function holdWords(configured: string, withDefault: boolean): string[] {
  const renamed = configured.toLowerCase() !== DEFAULT_HOLD_WORD;
  return renamed && withDefault ? [configured, DEFAULT_HOLD_WORD] : [configured];
}

/**
 * Whether a line that starts with `word` asks for a hold with `tag` as well,
 * as `x:fix` does when `x` holds. Pure. Asks the reader itself, so the two
 * cannot disagree about where a word ends.
 */
export function holdsToo(word: string, tag: string): boolean {
  return holdMarks(word, tag).length > 0;
}

/**
 * Every place where `text` asks for a hold with `tag`. Pure. Two forms count:
 * a line that starts with the tag, whatever follows it, and a hidden marker
 * anywhere on a line (`<!-- tag reason="..." -->`). What follows the tag is the
 * reason. Case does not matter, nor do spaces, list markers, task boxes,
 * emphasis and backticks before the tag: it is copied from the documentation
 * with its backticks.
 *
 * Invariants:
 * - Reading is generous, because a hold only stops, and one that a person wrote
 *   and Hail missed lets a pull request merge. Only a fenced code block and a
 *   `>` quote are examples or someone else's words. An indented line counts: it
 *   may as well be a nested list item. So does a line inside an HTML comment.
 * - The tag must end as a word: `<tag>-later` is another word.
 * - The work grows with the length of the text, whatever it holds.
 */
export function holdMarks(text: string, tag: string): HoldMark[] {
  if (tag === "") return [];
  const marks: HoldMark[] = [];
  for (const [index, { text: line, reason: inert }] of scanProse(text).entries()) {
    if (inert === "fence" || inert === "quote") continue;
    const plain = plainReason(line, tag);
    const reasons = plain === null ? hiddenReasons(line, tag) : [plain];
    marks.push(...reasons.map((reason) => ({ reason, line: index + 1 })));
    if (marks.length >= MAX_MARKS) break;
  }
  return marks;
}

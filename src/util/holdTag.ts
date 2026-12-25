import { scanProse } from "./tags.js";

/** One place in a text that asks for a hold. */
export interface HoldMark {
  /** What the writer gave as the reason, or "". Untrusted text. */
  readonly reason: string;
  /** The line it stands on, counted from 1. */
  readonly line: number;
}

// List markers and task boxes, repeated for a nested list written on one line.
const LIST = String.raw`(?:(?:[-*+]|\d{1,9}[.)])\s+(?:\[[ xX]\]\s+)?)*`;

function patterns(tag: string): { readonly marker: RegExp; readonly plain: RegExp } {
  const word = tag.replace(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`);
  return {
    marker: new RegExp(String.raw`<!--\s*${word}(?:\s+(.*?))?\s*-->`, "giu"),
    plain: new RegExp(String.raw`^\s*${LIST}${word}(?:\s+(reason\s*=.*))?\s*$`, "iu"),
  };
}

function reasonOf(rest: string): string {
  return /"([^"]*)"/u.exec(rest)?.[1] ?? rest;
}

/**
 * Every place where `text` asks for a hold with `tag`. Pure. Two forms count:
 * a hidden marker anywhere on a line (`<!-- tag reason="..." -->`), and a line
 * that holds only the tag, with or without a `reason="..."`. Case, surrounding
 * spaces and a list marker before the tag do not matter.
 *
 * Invariant: reading is generous, because a hold only stops, and one that a
 * person wrote and Hail missed lets a pull request merge. Only a fenced code
 * block and a `>` quote are examples or someone else's words. An indented line
 * counts: it may as well be a nested list item. So does a line inside an HTML
 * comment. A tag in the middle of a sentence is talk about the tag.
 */
export function holdMarks(text: string, tag: string): HoldMark[] {
  if (tag === "") return [];
  const { marker, plain } = patterns(tag);
  const marks: HoldMark[] = [];
  for (const [index, { text: line, reason: inert }] of scanProse(text).entries()) {
    if (inert === "fence" || inert === "quote") continue;
    const hidden = [...line.matchAll(marker)];
    const found = hidden.length > 0 ? hidden : [plain.exec(line)];
    for (const match of found) {
      if (match !== null) marks.push({ reason: reasonOf(match[1] ?? ""), line: index + 1 });
    }
  }
  return marks;
}

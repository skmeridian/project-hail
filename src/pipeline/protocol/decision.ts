/**
 * A read-only decision before a fix: parse one answer, then judge it against
 * the files the host read. Pure. The fix handler calls it when `fix.decide_first` is on.
 */
import { z } from "zod";

import { isRepoFilePath } from "../../util/repoFilePath.js";
import type {
  DecisionAnswer,
  DecisionClaim,
  DecisionFile,
  DecisionJudgement,
  DecisionMiss,
  DecisionParse,
  DecisionPassage,
  FindingDecision,
  StandingPassage,
} from "../types.js";
import { extractResultBlock } from "./extract.js";
import type { ExtractOptions } from "./extract.js";
import { MAX_ITEMS, MAX_LINE_CHARS, MAX_TEXT_CHARS } from "./schemas.js";

/** A passage counts only inside these lengths, after normalising. */
export const MIN_QUOTE_CHARS = 20;
export const MAX_QUOTE_CHARS = 300;

/** How many passages one finding may name. A later one does not count. */
const MAX_PASSAGES = 3;

/** Comment and list leaders stripped from the start of a line, longest first. */
const LEADERS = ["<!--", "//", "/*", "#", "*", ">", "-"] as const;

/** Words with a letter a passage must have: a row of signs or one long word proves nothing. */
const MIN_QUOTE_WORDS = 3;

/** The most characters of the file shown around a passage. */
const MAX_SHOWN_CHARS = 600;

const passage = z.object({
  for: z.enum(["elsewhere", "person", "rule"]),
  source: z.string().trim().max(MAX_LINE_CHARS),
  quote: z.string().trim().max(MAX_TEXT_CHARS),
});

const decisionItem = z.object({
  remedy: z.string().trim().min(1).max(MAX_LINE_CHARS),
  elsewhere: z.boolean(),
  person: z.boolean(),
  rule: z.boolean(),
  wrong: z.boolean(),
  reason: z.string().trim().max(MAX_TEXT_CHARS),
});

type ParsedAnswer = Omit<DecisionAnswer, "id">;

/** Options for {@link parseDecision}. `findingIds` is what the host asked about, in order. */
export interface DecisionParseOptions extends ExtractOptions {
  readonly findingIds: readonly string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function none(id: string, why: DecisionMiss): { id: string; decision: FindingDecision } {
  return { id, decision: { kind: "none", why } };
}

function noneAll(ids: readonly string[], why: DecisionMiss): DecisionParse {
  return { findings: ids.map((id) => none(id, why)) };
}

/** The first three passages, or null when one of those three does not fit. */
function evidenceOf(value: unknown): readonly DecisionPassage[] | null {
  if (!Array.isArray(value)) return null;
  const passages: DecisionPassage[] = [];
  for (const item of value.slice(0, MAX_PASSAGES)) {
    if (!isRecord(item)) return null;
    const parsed = passage.safeParse(item);
    if (!parsed.success) return null;
    passages.push(parsed.data);
  }
  return passages;
}

/**
 * Reads one decision block.
 *
 * An id the host did not ask about is dropped. Two items for one asked id,
 * or an item that does not fit, is no decision for that finding. A missing,
 * repeated or unreadable block is no decision for every finding. Unknown
 * keys are dropped. Each finding keeps at most three passages; a fourth is
 * ignored, and so is anything after it. Lengths are capped; a string over
 * its cap is refused, not shortened.
 *
 * @throws {TypeError} if `options.nonce` is missing or not a valid nonce.
 */
export function parseDecision(answer: string, options: DecisionParseOptions): DecisionParse {
  const ids = options.findingIds;
  const block = extractResultBlock(answer, options);
  if (!block.ok) return noneAll(ids, "unreadable");
  const root = isRecord(block.value) ? block.value : null;
  const findings = root?.["findings"];
  if (!Array.isArray(findings) || findings.length > MAX_ITEMS) return noneAll(ids, "unreadable");

  const asked = new Set(ids.map((id) => id.trim()));
  const buckets = new Map<string, ParsedAnswer | "bad" | "duplicate">();
  for (const item of findings) {
    if (!isRecord(item)) continue;
    const rawId = item["id"];
    if (typeof rawId !== "string") continue;
    const id = rawId.trim();
    if (!asked.has(id)) continue;
    const previous = buckets.get(id);
    if (previous !== undefined) {
      buckets.set(id, "duplicate");
      continue;
    }
    const parsed = decisionItem.safeParse(item);
    const evidence = evidenceOf(item["evidence"]);
    buckets.set(id, parsed.success && evidence !== null ? { ...parsed.data, evidence } : "bad");
  }

  return {
    findings: ids.map((id) => {
      const hit = buckets.get(id.trim());
      if (hit === undefined) return none(id, "absent");
      if (hit === "duplicate") return none(id, "duplicate");
      if (hit === "bad") return none(id, "unreadable");
      return {
        id,
        decision: { kind: "answer", answer: { id: id.trim(), ...hit } },
      };
    }),
  };
}

function stripLeaders(line: string): string {
  let rest = line.trimStart();
  let progressed = true;
  while (progressed) {
    progressed = false;
    for (const leader of LEADERS) {
      if (!rest.startsWith(leader)) continue;
      rest = rest.slice(leader.length).trimStart();
      progressed = true;
      break;
    }
  }
  return rest;
}

function linesOf(text: string): string[] {
  return text.replace(/\r\n?/gu, "\n").split("\n");
}

/** One line in comparison form: case, runs of white space, leaders and invisible characters do not count. */
function normaliseLine(line: string): string {
  return stripLeaders(line.replace(/\p{Cf}/gu, ""))
    .toLowerCase()
    .replace(/\s+/gu, " ")
    .trim();
}

function normalisePassage(text: string): string {
  return linesOf(text)
    .map(normaliseLine)
    .filter((line) => line !== "")
    .join(" ");
}

/** The whole lines of `text` that hold the passage, or null when it is not there. */
function linesHolding(text: string, passage: string): string | null {
  const whole = normalisePassage(text);
  const at = whole.indexOf(passage);
  if (at < 0) return null;
  const held: string[] = [];
  let start = 0;
  for (const line of linesOf(text)) {
    const normalised = normaliseLine(line);
    if (normalised === "") continue;
    const end = start + normalised.length;
    if (end > at && start < at + passage.length) held.push(line.trim());
    start = end + 1;
  }
  const shown = held.join("\n");
  if (shown.length <= MAX_SHOWN_CHARS) return shown;
  // Too long to show whole: the passage in the middle, in comparison form.
  const around = Math.floor((MAX_SHOWN_CHARS - passage.length) / 2);
  const from = Math.max(0, at - around);
  const to = at + passage.length + around;
  return `${from > 0 ? "…" : ""}${whole.slice(from, to)}${to < whole.length ? "…" : ""}`;
}

function acceptableSource(source: string): boolean {
  // `isRepoFilePath` accepts a Windows drive path. A source is never absolute.
  return isRepoFilePath(source) && !/^[A-Za-z]:/u.test(source);
}

/** Grounds in the order a yes is taken. Only `elsewhere` counts in a file the pull request adds. */
const GROUNDS = [
  { key: "rule", ground: "repo-rule" },
  { key: "elsewhere", ground: "not-ours" },
  { key: "person", ground: "needs-person" },
] as const;

/** How far a passage got. A later one is what is reported when none stand. */
type PassageFail = "source" | "quote" | "unreadable" | "not-found";

const FAIL_RANK: Readonly<Record<PassageFail, number>> = {
  source: 0,
  quote: 1,
  unreadable: 2,
  "not-found": 3,
};

interface ReadyPassage {
  readonly for: DecisionClaim;
  readonly source: string;
  readonly quote: string;
  readonly passage: string;
  readonly fail: PassageFail | null;
}

function prepare(raw: DecisionPassage): ReadyPassage {
  const source = raw.source.trim();
  const quote = raw.quote.trim();
  const ready = { for: raw.for, source, quote };
  if (!acceptableSource(source)) return { ...ready, passage: "", fail: "source" };
  const normalised = normalisePassage(quote);
  const words = normalised.split(" ").filter((word) => /\p{L}/u.test(word)).length;
  const fits =
    normalised.length >= MIN_QUOTE_CHARS &&
    normalised.length <= MAX_QUOTE_CHARS &&
    words >= MIN_QUOTE_WORDS;
  return { ...ready, passage: normalised, fail: fits ? null : "quote" };
}

/** The passage as it stands in the file, or why it does not stand for its ground. */
function prove(
  file: DecisionFile | undefined,
  { for: claim, source, quote, passage }: ReadyPassage,
): StandingPassage | PassageFail {
  if (file === undefined || file.head === null) return "unreadable";
  const lines = linesHolding(file.head, passage);
  if (lines === null) return "not-found";
  if (file.newHere) {
    if (claim !== "elsewhere") return "not-found";
  } else {
    if (file.base === null) return "unreadable";
    if (!normalisePassage(file.base).includes(passage)) return "not-found";
  }
  return { source, quote, lines, changedHere: file.changedHere, newHere: file.newHere };
}

/**
 * Judges one parsed answer.
 *
 * Each passage is checked on its own, for the ground it was given for and no
 * other. It must be in the file at the head and at the base: text the pull
 * request adds to a file does not count, whatever it is called, and text it
 * removes or rewrites no longer counts. In a file that did not exist at the
 * base, only `elsewhere` stands (a copy that was just added). One standing passage is enough, in the order rule, elsewhere,
 * person. `wrong` never withholds. Anything missing, unreadable or not found
 * does not.
 */
export function judgeDecision(
  answer: DecisionAnswer,
  files: readonly DecisionFile[],
): DecisionJudgement {
  const claimed = GROUNDS.filter((item) => answer[item.key]);
  if (claimed.length === 0) return { withheld: false, why: "no-ground" };
  const reason = answer.reason.trim();
  if (reason === "") return { withheld: false, why: "missing" };

  const prepared = answer.evidence.map(prepare);
  let worst: PassageFail | null = null;
  const note = (fail: PassageFail): void => {
    if (worst === null || FAIL_RANK[fail] > FAIL_RANK[worst]) worst = fail;
  };

  for (const item of claimed) {
    const stood: StandingPassage[] = [];
    for (const ready of prepared) {
      if (ready.for !== item.key) continue;
      const found =
        ready.fail ??
        prove(
          files.find((file) => file.path === ready.source),
          ready,
        );
      if (typeof found === "string") note(found);
      else stood.push(found);
    }
    if (stood.length > 0) return { withheld: true, ground: item.ground, passages: stood, reason };
  }
  return { withheld: false, why: worst ?? "quote" };
}

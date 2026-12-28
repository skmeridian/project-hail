/**
 * A read-only decision before a fix: parse one answer, then judge it against
 * the files the host read. Pure. Nothing calls this yet.
 */
import { z } from "zod";

import { isRepoFilePath } from "../../util/repoFilePath.js";
import type {
  DecisionAnswer,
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

const passage = z.object({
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

/** Comparison form: case, runs of white space, CRLF and line-start leaders do not count. */
function normalisePassage(text: string): string {
  return text
    .replace(/\r\n?/gu, "\n")
    .split("\n")
    .map(stripLeaders)
    .join("\n")
    .toLowerCase()
    .replace(/\s+/gu, " ")
    .trim();
}

function acceptableSource(source: string): boolean {
  // `isRepoFilePath` accepts a Windows drive path. A source is never absolute.
  return isRepoFilePath(source) && !/^[A-Za-z]:/u.test(source);
}

/** Grounds in the order a yes is taken. `where` is which text must hold the passage. */
const GROUNDS = [
  { key: "rule", ground: "repo-rule", where: "both" },
  { key: "elsewhere", ground: "not-ours", where: "head" },
  { key: "person", ground: "needs-person", where: "head" },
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
  readonly source: string;
  readonly quote: string;
  readonly passage: string;
  readonly fail: PassageFail | null;
}

function prepare(raw: DecisionPassage): ReadyPassage {
  const source = raw.source.trim();
  const quote = raw.quote.trim();
  if (!acceptableSource(source)) return { source, quote, passage: "", fail: "source" };
  const normalised = normalisePassage(quote);
  if (normalised.length < MIN_QUOTE_CHARS || normalised.length > MAX_QUOTE_CHARS) {
    return { source, quote, passage: normalised, fail: "quote" };
  }
  return { source, quote, passage: normalised, fail: null };
}

/** The file when the passage stands in the texts this ground reads, or why it does not. */
function prove(
  file: DecisionFile | undefined,
  passage: string,
  where: "both" | "head",
): DecisionFile | PassageFail {
  if (file === undefined) return "unreadable";
  const texts = where === "head" ? [file.head] : [file.base, file.head];
  if (texts.some((text) => text === null)) return "unreadable";
  const found = texts.every((text) => text !== null && normalisePassage(text).includes(passage));
  return found ? file : "not-found";
}

/**
 * Judges one parsed answer.
 *
 * Each passage is checked on its own for every claimed ground. `rule` stands
 * only when the same passage is in the file at the base and at the head: one
 * the pull request adds does not count, and one it removes or rewrites no
 * longer counts. `elsewhere` and `person` stand when it is in the file at the
 * head. One standing passage is enough, in that order. The result lists only
 * the passages that stood. `wrong` never withholds. Anything missing,
 * unreadable or not found does not.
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
    for (const passage of prepared) {
      if (passage.fail !== null) {
        note(passage.fail);
        continue;
      }
      const found = prove(
        files.find((file) => file.path === passage.source),
        passage.passage,
        item.where,
      );
      if (typeof found === "string") {
        note(found);
        continue;
      }
      stood.push({ source: passage.source, quote: passage.quote, changedHere: found.changedHere });
    }
    if (stood.length > 0) return { withheld: true, ground: item.ground, passages: stood, reason };
  }
  return { withheld: false, why: worst ?? "quote" };
}

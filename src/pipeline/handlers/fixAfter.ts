/**
 * What the host does after a fix was pushed: judge the fixer's claims
 * against what it measured, post the replies and the summary, and resolve
 * only the threads whose claims held.
 */
import type { HandlerContext, JsonObject, JsonValue } from "../../core/types.js";
import type { ReviewThread, ThreadReply } from "../../forge/types.js";
import { writeModeOf } from "../../forge/writeGuard.js";
import { formatMarker } from "../../util/markers.js";
import { MAX_NOTICE_FIELD_CHARS } from "../notices.js";
import { guardOutbound } from "../outboundGuard.js";
import {
  decideThreadResolution,
  judgeDecline,
  judgeFixClaim,
  judgeNoChange,
} from "../protocol/claims.js";
import type { CheckedFixResult } from "../protocol/parse.js";
import {
  sameFinding,
  type ClaimJudgement,
  type FindingFingerprint,
  type FixClaimCheck,
  type NoChangeGround,
} from "../types.js";
import type { Notice } from "../types.js";
import type { Scope } from "./common.js";
import { diffHash } from "./reviewedBase.js";
import { effect, markDone } from "./effect.js";
import { checkNotes } from "./fixCheckStop.js";
import type { CheckNotes, FixCheckout, FixSettings } from "./fixPorts.js";
import type { FixThread } from "./fixThreads.js";
import type { AgentStepDeps, AgentStepSettings } from "./ports.js";
import {
  ConsentWithdrawnError,
  OffFoundError,
  postOnce,
  requireConsent,
  stopIfOff,
} from "./post.js";
import { requireAbsent } from "./postAbsent.js";
import type { PostResult } from "./post.js";
import { ownershipLost } from "./shared.js";
import { THREAD_RESOLVE_EFFECT, recordSettledReply } from "./threadRecord.js";
import { newestShown, saysMoreThanShown } from "./threadVoices.js";
import { recordVerifiedFix } from "./verifiedFix.js";

/** Effect kinds of the fix step's outward writes. */
export const FIX_POST_EFFECT = "fix-post";
export const THREAD_REPLY_EFFECT = "thread-reply";
/** The record that shadow mode held a resolve back, keyed `<commit>:<thread>`: a live run would have resolved it. */
export const WOULD_RESOLVE_EFFECT = "thread-would-resolve";
/** The host's judgement of one disposition. */
export interface JudgedClaim {
  /** The finding id, or the id of the review thread the disposition answers. */
  readonly finding: string;
  readonly claimed: "fixed" | "declined" | "deferred" | "no-change";
  /**
   * `verified` and `accepted` (a decline that cites a trusted instruction
   * line) are claims that stood. `left-open` is an accepted `no-change`.
   * None of them is a pass: a decline and a no-change leave the finding open.
   */
  readonly judgement: Exclude<ClaimJudgement, "unanswered">;
  /** Stable lowercase code for a claim that did not hold. */
  readonly reason?: string;
  /** The claimed commit and the test that proved it, on a verified claim only. */
  readonly sha?: string;
  readonly test?: string;
  /** On a `no-change`: why the fixer would not edit, and the file it pointed at. */
  readonly ground?: NoChangeGround;
  readonly source?: string;
  /** The fixer's reason, only when the no-change was accepted. Untrusted text. */
  readonly because?: string;
  /**
   * The canonical answer, one line, present only where the claim stands and
   * has everything the form names: `Fixed in <sha>. Test: <test>`,
   * `Declined. Spec: <line>` or `Deferred to #<n>.` The merge gate counts no
   * other reply of the bot's as an answer to a thread.
   */
  readonly answer?: string;
}

const flat = (text: string): string => text.replace(/\s+/gu, " ").trim().slice(0, 300);

/**
 * Judges every disposition of a fix result.
 *
 * Invariant: a claim is verified by what the host measured on the pushed
 * branch, never by its wording; a decline counts only against a trusted
 * instruction line; a deferral and a no-change close nothing. A no-change
 * whose source is not a regular file of the judged commit is rejected. A
 * measurement that could not be made is an `infra-error`, never verified
 * and never refuted. An abort and a broken git-directory seal propagate.
 */
export async function judgeClaims(
  checkout: Pick<FixCheckout, "observeClaim" | "sourceFile">,
  result: Pick<CheckedFixResult, "dispositions">,
  specLines: readonly string[],
  settings: Pick<FixSettings, "claimPolicy">,
): Promise<JudgedClaim[]> {
  const judged: JudgedClaim[] = [];
  for (const claim of result.dispositions) {
    if (claim.kind === "no-change") {
      const decision = await judgeNoChange(claim.source, (path) => checkout.sourceFile(path));
      judged.push({
        finding: claim.finding,
        claimed: "no-change",
        judgement: decision.kind,
        ground: claim.ground,
        source: claim.source,
        ...(decision.kind === "rejected" ? { reason: decision.reason } : {}),
        ...(decision.kind === "left-open" ? { because: claim.reason } : {}),
      });
      continue;
    }
    if (claim.kind === "deferred") {
      const issue = /^#\d+$/u.test(claim.tracking.trim()) ? claim.tracking.trim() : null;
      judged.push({
        finding: claim.finding,
        claimed: "deferred",
        judgement: "deferred",
        ...(issue === null ? {} : { answer: `Deferred to ${issue}.` }),
      });
      continue;
    }
    if (claim.kind === "declined") {
      const decline = judgeDecline(
        claim,
        specLines.map((text) => ({ text })),
      );
      judged.push({
        finding: claim.finding,
        claimed: "declined",
        judgement: decline.kind,
        ...(decline.kind === "rejected"
          ? { reason: decline.reason }
          : { answer: `Declined. Spec: ${flat(decline.spec.text)}` }),
      });
      continue;
    }
    let check: FixClaimCheck;
    try {
      const observed = await checkout.observeClaim({
        sha: claim.sha,
        ...(claim.test === undefined ? {} : { test: claim.test }),
        ...(claim.testName === undefined ? {} : { testName: claim.testName }),
      });
      check = judgeFixClaim(claim, observed, settings.claimPolicy);
    } catch {
      check = { kind: "infra-error", finding: claim.finding, detail: "observation failed" };
    }
    judged.push({
      finding: claim.finding,
      claimed: "fixed",
      judgement: check.kind,
      ...(check.kind === "refuted" ? { reason: check.why } : {}),
      ...(check.kind === "verified" ? { sha: claim.sha } : {}),
      ...(check.kind === "verified" && claim.test !== undefined
        ? { test: claim.test, answer: `Fixed in ${claim.sha}. Test: ${flat(claim.test)}` }
        : {}),
    });
  }
  return judged;
}

/**
 * The claim one review thread rests on: the disposition that names the
 * thread's own id, and no other.
 *
 * Invariant: a thread is its own finding. A fix of some other finding, however
 * near in the file, never counts. When a finding of the review happens to
 * carry the same id the disposition is ambiguous, and the thread has no claim.
 */
export function claimOfThread(
  threadId: string,
  findingIds: readonly string[],
  judged: readonly JudgedClaim[],
): JudgedClaim | null {
  if (findingIds.includes(threadId)) return null;
  return judged.find((claim) => claim.finding === threadId) ?? null;
}

/** A judged claim as `decideThreadResolution` takes it. A decline, a deferral or a no-change, like silence, closes nothing. */
function resolutionClaim(claim: JudgedClaim | null): FixClaimCheck["kind"] | null {
  if (
    claim === null ||
    claim.judgement === "deferred" ||
    claim.judgement === "accepted" ||
    claim.judgement === "left-open"
  ) {
    return null;
  }
  return claim.judgement === "rejected" ? "refuted" : claim.judgement;
}

export const MAX_REPLIES = 20;
export const MAX_REPLY_CHARS = 4_000;

/** Where the outward writes of one fix go. */
export interface FixAudience {
  readonly ctx: HandlerContext;
  readonly scope: Scope;
  readonly threadKey: string;
  /** The head the fix round ended at: the pushed head, or the unchanged one. */
  readonly newHead: string;
}

const short = (sha: string): string => sha.replace(/[^0-9A-Za-z]/gu, "").slice(0, 12);

const cleanId = (text: string): string => text.replace(/[^0-9A-Za-z_-]/gu, "").slice(0, 40);

/** How long of the fixer's own reason is quoted in one sentence. A notice shares a tighter budget. */
const REASON_CAP = 500;

/** How long of the file's own lines is quoted before the reason has to give its room up. */
const LINES_CAP = 500;

/** How long of a source path is quoted before a notice has to share its field. */
const SOURCE_CAP = 200;

/** Longest reason and longest path of each answer in one notice, tried in this order until all fit. */
const ROOM: readonly (readonly [reason: number, source: number])[] = [
  [REASON_CAP, SOURCE_CAP],
  [400, SOURCE_CAP],
  [300, SOURCE_CAP],
  [200, SOURCE_CAP],
  [100, 100],
  [0, 100],
  [0, 40],
  [0, 10],
];

const GROUND_WORDS: Readonly<Record<NoChangeGround, string>> = {
  "not-ours": "a copy from outside this repository, so its source has to change",
  "needs-person": "it needs something only a person can supply or approve",
  "repo-rule": "the repository's written rules forbid the change",
  "not-a-problem": "the finding is wrong",
};

const GROUND_NAMES: readonly NoChangeGround[] = [
  "not-ours",
  "needs-person",
  "repo-rule",
  "not-a-problem",
];

function isGround(value: string): value is NoChangeGround {
  return (GROUND_NAMES as readonly string[]).includes(value);
}

/** An accepted no-change: what the notice quotes. The fixer's reason is untrusted text. */
export interface NoChangeFact {
  readonly finding: string;
  readonly ground: NoChangeGround;
  readonly source: string;
  readonly reason: string;
  /** The passage that stood, when a read-only decision withheld the finding. */
  readonly quote?: string;
  /** The whole lines of the file that the passage stands in. */
  readonly lines?: string;
  /** Whether this pull request changes the file that passage is in. */
  readonly changedHere?: boolean;
  /** Whether this pull request adds that file. The notice says so ahead of `changedHere`. */
  readonly newHere?: boolean;
  /** Set when the read-only decision gave this fact. Absent: the fixer did. */
  readonly byDecision?: true;
  /**
   * The decision-cut epoch in force when this fact was stored. Absent counts
   * as zero. A person's fix or retry makes an earlier one unused.
   */
  readonly epoch?: number;
  /** The finding's ledger key, once it has been stored or carried to a head. */
  readonly key?: string;
  /** The head the decision was given at. A later head compares file bytes with it. */
  readonly at?: string;
  /** Every file a standing passage named. */
  readonly quoted?: readonly string[];
  /** Hash of the `Spec:` lines in force when the decision was given. */
  readonly spec?: string;
  /** The finding's fingerprint, so a later head can recognise it. */
  readonly print?: FindingFingerprint;
  /** The decision also said the finding was wrong. Stored, and never a withhold on its own. */
  readonly wrong?: true;
}

/**
 * An accepted no-change kept with the left-open row.
 * `key` is the finding's row key, the same key as in `findings`.
 */
export interface StoredNoChange extends NoChangeFact {
  readonly key: string;
}

function isJsonRecord(value: JsonValue): value is { readonly [key: string]: JsonValue } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A JSON list. A type predicate, so the items stay `JsonValue` rather than `any`. */
function isJsonArray(value: JsonValue | undefined): value is readonly JsonValue[] {
  return Array.isArray(value);
}

/** A non-empty JSON list. A type predicate, so the items stay `JsonValue` rather than `any`. */
function isJsonList(value: JsonValue | undefined): value is readonly JsonValue[] {
  return isJsonArray(value) && value.length > 0;
}

/** A whole number, absent, or malformed. */
function storedEpoch(value: JsonValue | undefined): number | undefined | null {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) return null;
  return value;
}

/** A present string, absent, or malformed. */
function optionalText(value: JsonValue | undefined): string | undefined | null {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value === "") return null;
  return value;
}

/** A fingerprint stored on a decision fact, or null when the field is malformed. */
function storedPrint(value: JsonValue | undefined): FindingFingerprint | undefined | null {
  if (value === undefined) return undefined;
  if (!isJsonRecord(value)) return null;
  const source = value["source"];
  const path = value["path"];
  const line = value["line"];
  const titleHash = value["titleHash"];
  if (source !== "internal" && source !== "external") return null;
  if (path !== null && typeof path !== "string") return null;
  if (line !== null && typeof line !== "number") return null;
  if (typeof titleHash !== "string" || titleHash === "") return null;
  return { source, path, line, titleHash };
}

/** Paths a decision named, or null when the field is malformed. */
function storedPaths(value: JsonValue | undefined): readonly string[] | undefined | null {
  if (value === undefined) return undefined;
  if (!isJsonArray(value)) return null;
  const paths: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item === "") return null;
    paths.push(item);
  }
  return paths;
}

/**
 * The no-change facts on a left-open row, in the order the notice quotes them.
 * Null when the list is not whole, or a fact has no finding key. A row written
 * that way (never released) is unreadable: there is no path that reads it by
 * finding id.
 */
function storedNoChange(detail: JsonObject | null): readonly StoredNoChange[] | null {
  const raw = detail?.["noChange"];
  if (!isJsonList(raw)) return null;
  const facts: StoredNoChange[] = [];
  for (const item of raw) {
    if (!isJsonRecord(item)) return null;
    const key = item["key"];
    const finding = item["finding"];
    const ground = item["ground"];
    const source = item["source"];
    const reason = item["reason"];
    if (typeof key !== "string" || key === "") return null;
    if (typeof finding !== "string" || typeof source !== "string" || typeof reason !== "string") {
      return null;
    }
    if (typeof ground !== "string" || !isGround(ground)) return null;
    const quote = optionalText(item["quote"]);
    const lines = optionalText(item["lines"]);
    const at = optionalText(item["at"]);
    const spec = optionalText(item["spec"]);
    const quoted = storedPaths(item["quoted"]);
    const print = storedPrint(item["print"]);
    const changedHere = item["changedHere"];
    const newHere = item["newHere"];
    const byDecision = item["byDecision"];
    const wrong = item["wrong"];
    const told = item["told"];
    const epoch = storedEpoch(item["epoch"]);
    if (
      quote === null ||
      lines === null ||
      at === null ||
      spec === null ||
      quoted === null ||
      print === null ||
      epoch === null
    ) {
      return null;
    }
    if (changedHere !== undefined && typeof changedHere !== "boolean") return null;
    if (newHere !== undefined && typeof newHere !== "boolean") return null;
    if (byDecision !== undefined && byDecision !== true) return null;
    if (wrong !== undefined && wrong !== true) return null;
    // An old row may still say `told`. It is not read: a posted notice is the proof.
    if (told !== undefined && told !== true) return null;
    facts.push({
      ...{ key, finding, ground, source, reason },
      ...(quote === undefined ? {} : { quote }),
      ...(lines === undefined ? {} : { lines }),
      ...(changedHere === undefined ? {} : { changedHere }),
      ...(newHere === undefined ? {} : { newHere }),
      ...(byDecision === true ? { byDecision: true } : {}),
      ...(at === undefined ? {} : { at }),
      ...(quoted === undefined ? {} : { quoted }),
      ...(spec === undefined ? {} : { spec }),
      ...(print === undefined ? {} : { print }),
      ...(wrong === true ? { wrong: true } : {}),
      ...(epoch === undefined ? {} : { epoch }),
    });
  }
  return facts;
}

/** One stored fact, with the decision's fields only when it has them. */
function noChangeRecord(fact: StoredNoChange): JsonObject {
  return {
    ...{ key: fact.key, finding: fact.finding, ground: fact.ground },
    ...{ source: fact.source, reason: fact.reason },
    ...(fact.quote === undefined ? {} : { quote: fact.quote }),
    ...(fact.lines === undefined ? {} : { lines: fact.lines }),
    ...(fact.changedHere === undefined ? {} : { changedHere: fact.changedHere }),
    ...(fact.newHere === undefined ? {} : { newHere: fact.newHere }),
    ...(fact.byDecision === true ? { byDecision: true } : {}),
    ...(fact.epoch === undefined ? {} : { epoch: fact.epoch }),
    ...(fact.at === undefined ? {} : { at: fact.at }),
    ...(fact.quoted === undefined ? {} : { quoted: [...fact.quoted] }),
    ...(fact.spec === undefined ? {} : { spec: fact.spec }),
    ...(fact.print === undefined
      ? {}
      : {
          print: {
            source: fact.print.source,
            path: fact.print.path,
            line: fact.print.line,
            titleHash: fact.print.titleHash,
          },
        }),
    ...(fact.wrong === true ? { wrong: true } : {}),
  };
}

/** An accepted no-change: the host found the source file and left the finding open. */
export function acceptedNoChange(claim: JudgedClaim): claim is JudgedClaim & {
  readonly ground: NoChangeGround;
  readonly source: string;
  readonly because: string;
} {
  return (
    claim.claimed === "no-change" &&
    claim.judgement === "left-open" &&
    claim.ground !== undefined &&
    claim.source !== undefined &&
    claim.because !== undefined
  );
}

/** The accepted no-change answers, in disposition order. */
export function acceptedNoChangeFacts(claims: readonly JudgedClaim[]): NoChangeFact[] {
  return claims.filter(acceptedNoChange).map((claim) => ({
    finding: claim.finding,
    ground: claim.ground,
    source: claim.source,
    reason: claim.because,
  }));
}

/**
 * An accepted no-change that stops the pull request: the finding blocks, and
 * it was not handed back to an external reviewer. A no-change is never a
 * decline, so it is not handed back; the check stays so a later change cannot
 * stop on one that was.
 */
export function blocksAsNoChange(
  claim: JudgedClaim,
  blockingIds: readonly string[],
  handedBack: readonly string[],
): boolean {
  return (
    acceptedNoChange(claim) &&
    blockingIds.includes(claim.finding) &&
    !handedBack.includes(claim.finding)
  );
}

/** A blocking finding left open beside a no-change, with the answer the host posted. */
export interface AnswerFact {
  readonly finding: string;
  readonly claimed: "declined" | "deferred";
  /** The canonical answer, or empty when the claim stands without one. */
  readonly answer: string;
  /** A decline handed back: its reviewer still has to look, and this notice says so. */
  readonly reviewer?: true;
}

/** {@link AnswerFact} stored on the row, under the finding's row key. */
export interface StoredAnswer extends AnswerFact {
  readonly key: string;
}

/**
 * Declines and deferrals of blocking findings that stay open, in disposition
 * order. A decline handed back to an external reviewer is included: a round
 * that stops for a blocking no-change does not ask that reviewer, so the
 * notice names the decline.
 */
export function openAnswerFacts(
  claims: readonly JudgedClaim[],
  blockingIds: readonly string[],
  handedBack: readonly string[],
): AnswerFact[] {
  const answers: AnswerFact[] = [];
  for (const claim of claims) {
    if (claim.claimed !== "declined" && claim.claimed !== "deferred") continue;
    const stood =
      claim.claimed === "declined"
        ? claim.judgement === "accepted"
        : claim.judgement === "deferred";
    if (!stood) continue;
    if (!blockingIds.includes(claim.finding)) continue;
    const reviewer = claim.claimed === "declined" && handedBack.includes(claim.finding);
    answers.push({
      finding: claim.finding,
      claimed: claim.claimed,
      answer: claim.answer ?? "",
      ...(reviewer ? { reviewer: true } : {}),
    });
  }
  return answers;
}

/** A finding the decision answered and did not withhold. It is not left open. */
export interface StoredDecided {
  readonly key: string;
  readonly finding: string;
  /** The decision said the finding was wrong. */
  readonly wrong?: true;
  /** Hash of the `Spec:` lines in force. Absent on a row from before that check: asked again. */
  readonly spec?: string;
  /** The decision-cut epoch in force. Absent counts as zero. */
  readonly epoch?: number;
}

/** A finding a posted notice named in full. */
export interface NamedRef {
  readonly key: string;
  readonly print: FindingFingerprint;
}

/** What one row for a head stores: the findings left open, and the notice's facts. */
export interface StoredLeftOpen {
  /** Ledger keys of the findings, each id with its fingerprint, not the bare id. */
  readonly keys: readonly string[];
  /** Accepted no-change answers, or null when this round's notice is `findings-open`. */
  readonly noChange: readonly StoredNoChange[] | null;
  readonly answered: readonly StoredAnswer[];
  /**
   * Decision answers that did not withhold. Absent on a row written before
   * that step. These keys are not in `keys`: the fixer is still asked.
   */
  readonly decided?: readonly StoredDecided[];
}

function storedAnswers(raw: JsonValue | undefined): readonly StoredAnswer[] | null {
  if (raw === undefined) return [];
  if (!isJsonArray(raw)) return null;
  const answers: StoredAnswer[] = [];
  for (const item of raw) {
    if (!isJsonRecord(item)) return null;
    const key = item["key"];
    const finding = item["finding"];
    const claimed = item["claimed"];
    const answer = item["answer"];
    const reviewer = item["reviewer"];
    if (typeof key !== "string" || key === "") return null;
    if (typeof finding !== "string" || finding === "") return null;
    if (claimed !== "declined" && claimed !== "deferred") return null;
    if (typeof answer !== "string") return null;
    if (reviewer !== undefined && reviewer !== true) return null;
    answers.push({
      key,
      finding,
      claimed,
      answer,
      ...(reviewer === true ? { reviewer: true } : {}),
    });
  }
  return answers;
}

function storedDecided(raw: JsonValue | undefined): readonly StoredDecided[] | null {
  if (raw === undefined) return [];
  if (!isJsonArray(raw)) return null;
  const decided: StoredDecided[] = [];
  for (const item of raw) {
    if (!isJsonRecord(item)) return null;
    const key = item["key"];
    const finding = item["finding"];
    const wrong = item["wrong"];
    const spec = optionalText(item["spec"]);
    const epoch = storedEpoch(item["epoch"]);
    if (typeof key !== "string" || key === "") return null;
    if (typeof finding !== "string" || finding === "") return null;
    if (wrong !== undefined && wrong !== true) return null;
    if (spec === null || epoch === null) return null;
    decided.push({
      ...{ key, finding },
      ...(wrong === true ? { wrong: true } : {}),
      ...(spec === undefined ? {} : { spec }),
      ...(epoch === undefined ? {} : { epoch }),
    });
  }
  return decided;
}

/**
 * The round row for one head. Null when it is missing, empty, or not whole,
 * including a fact or answer written without its finding key: the fixer is
 * asked again rather than skipping findings the row cannot name. A row that
 * only records decision answers (nothing withheld) is readable.
 */
export function storedLeftOpen(detail: JsonObject | null): StoredLeftOpen | null {
  if (detail === null) return null;
  const decided = storedDecided(detail["decided"]);
  if (decided === null) return null;
  const raw = detail["findings"];
  const keys: string[] = [];
  if (raw !== undefined) {
    if (!isJsonArray(raw)) return null;
    for (const item of raw) {
      if (typeof item !== "string" || item === "") return null;
      keys.push(item);
    }
  }
  if (keys.length === 0 && decided.length === 0) return null;
  let noChange: readonly StoredNoChange[] | null = null;
  if (detail["noChange"] !== undefined) {
    noChange = storedNoChange(detail);
    if (noChange === null) return null;
  }
  const answered = storedAnswers(detail["answered"]);
  if (answered === null) return null;
  return { keys, noChange, answered, ...(decided.length === 0 ? {} : { decided }) };
}

/**
 * The stored facts and answers whose key is a blocking finding open now.
 * Anything else names a finding the latest review does not still raise
 * under that identity, so a later notice leaves it out.
 */
export function stillOpenFacts(
  stored: StoredLeftOpen,
  openKeys: ReadonlySet<string>,
): {
  readonly noChange: readonly StoredNoChange[];
  readonly answered: readonly StoredAnswer[];
} {
  const keep = <T extends { readonly key: string }>(items: readonly T[]): T[] =>
    items.filter((item) => openKeys.has(item.key));
  return { noChange: keep(stored.noChange ?? []), answered: keep(stored.answered) };
}

/** Drop stored entries this round answered again, then keep this round's. */
function replaceByKey<T extends { readonly key: string }>(
  previous: readonly T[],
  drop: ReadonlySet<string>,
  next: readonly T[],
): T[] {
  return [...previous.filter((item) => !drop.has(item.key)), ...next];
}

/**
 * The detail of the one left-open row. Findings already stored stay, and this
 * round's are added. An older fact or answer is replaced when this round
 * answers that same key again (`judgedKeys`, or a fact or answer stored now).
 * A bare finding id is not an identity: the same id can name a new finding.
 */
export function leftOpenDetail(
  previous: StoredLeftOpen | null,
  keys: readonly string[],
  judgedKeys: readonly string[],
  facts: readonly StoredNoChange[],
  answers: readonly StoredAnswer[],
  decided?: readonly StoredDecided[],
): JsonObject {
  const seen = new Set(previous?.keys ?? []);
  const findings = [...(previous?.keys ?? [])];
  for (const key of keys) {
    if (key === "" || seen.has(key)) continue;
    seen.add(key);
    findings.push(key);
  }
  const drop = new Set([
    ...judgedKeys,
    ...facts.map((fact) => fact.key),
    ...answers.map((item) => item.key),
  ]);
  const noChange = replaceByKey(previous?.noChange ?? [], drop, facts);
  const answered = replaceByKey(previous?.answered ?? [], drop, answers);
  // Omitted: the fixer did not answer the decision again, so the earlier answers stay.
  const decidedNext =
    decided === undefined
      ? (previous?.decided ?? []).filter((item) => !drop.has(item.key))
      : replaceByKey(previous?.decided ?? [], drop, decided);
  return {
    findings,
    ...(noChange.length === 0 ? {} : { noChange: noChange.map(noChangeRecord) }),
    ...(answered.length === 0
      ? {}
      : {
          answered: answered.map((item): JsonObject => ({
            key: item.key,
            finding: item.finding,
            claimed: item.claimed,
            answer: item.answer,
            ...(item.reviewer === true ? { reviewer: true } : {}),
          })),
        }),
    ...(decidedNext.length === 0
      ? {}
      : {
          decided: decidedNext.map((item): JsonObject => ({
            key: item.key,
            finding: item.finding,
            ...(item.wrong === true ? { wrong: true } : {}),
            ...(item.spec === undefined ? {} : { spec: item.spec }),
            ...(item.epoch === undefined ? {} : { epoch: item.epoch }),
          })),
        }),
  };
}

/**
 * Silence only when a posted notice named every finding that is open and
 * blocks at this head, and nothing was unreadable. `findings` is every
 * blocking finding, not only the ones this round just saw.
 */
export function everyBlockingTold(
  open: {
    readonly findings: readonly { readonly id: string; readonly fingerprint: FindingFingerprint }[];
    readonly declined: readonly { readonly id: string; readonly fingerprint: FindingFingerprint }[];
    readonly unreadable: number;
  },
  told: readonly { readonly key: string; readonly print?: FindingFingerprint }[],
  headSha: string,
): boolean {
  if (open.unreadable > 0) return false;
  const items = [...open.findings, ...open.declined];
  if (items.length === 0) return false;
  return items.every((finding) =>
    told.some(
      (item) =>
        item.key === leftOpenKey(headSha, finding) ||
        (item.print !== undefined && sameFinding(item.print, finding.fingerprint)),
    ),
  );
}

/** The ledger key of one finding at one head. The same recipe as the fix handler's row. */
export function leftOpenKey(
  headSha: string,
  finding: { readonly id: string; readonly fingerprint: FindingFingerprint },
): string {
  const { path, line, titleHash } = finding.fingerprint;
  return `${headSha}:${finding.id}:${diffHash(JSON.stringify([path, line, titleHash]))}`;
}

const FIXER_LEFT = "The fixer left a finding unchanged, and the finding stays open.";
const DECISION_LEFT = "A read-only look left a finding unchanged, and the finding stays open.";

/** The notice's `what`. A decision-only stop does not say the fixer left the finding. */
export function noChangeWhat(facts: readonly NoChangeFact[]): string {
  if (facts.length > 0 && facts.every((fact) => fact.byDecision === true)) return DECISION_LEFT;
  return FIXER_LEFT;
}

function plainSource(source: string): string {
  // eslint-disable-next-line no-control-regex -- replacing control characters is the point
  const cleaned = source.replace(/[`\u0000-\u001f\u007f\u2028\u2029]/gu, "?");
  return cleaned.replace(/\s+/gu, " ").trim();
}

/**
 * Untrusted text cut to `maxChars` after the outbound guard. The guard's own
 * truncation note is never the result: the input shrinks until the guarded
 * text fits, so a later guard of the same text does not grow it.
 */
function fitGuarded(text: string, commandTags: readonly string[], maxChars: number): string {
  if (maxChars <= 0 || text === "") return "";
  let clip = text.slice(0, maxChars);
  const guard = (value: string): string =>
    guardOutbound(value, {
      origin: "untrusted",
      maxChars: value.length + 64,
      commandTags,
    }).text;
  let guarded = guard(clip);
  while ((guarded.length > maxChars || guarded.includes("\n")) && clip.length > 0) {
    clip = clip.slice(0, -1);
    guarded = guard(clip);
  }
  return guarded.includes("\n") ? "" : guarded;
}

/** A path as inline code. The guard breaks a mention inside the code span. */
function asCode(text: string, commandTags: readonly string[], maxChars: number): string {
  return `\`${fitGuarded(text, commandTags, maxChars)}\``;
}

function oneSentence(id: string, ground: string, sourceCode: string, reason: string): string {
  const tail = reason === "" ? "" : ` ${reason}`;
  const line = `${id} was left unchanged (${ground}). Source: ${sourceCode}.${tail}`;
  return /[.!?]$/u.test(line) ? line : `${line}.`;
}

/** Host text. `newHere` wins. Empty when this pull request neither adds nor changes the file. */
function fileStatus(newHere: boolean, changedHere: boolean): string {
  if (newHere) return "Added by this pull request.";
  if (changedHere) return "Changed by this pull request.";
  return "";
}

/**
 * The decision's sentence: the finding, the file, the whole lines, the model's
 * reason, then whether this pull request added or changed the file. The status
 * stays outside anything that was shortened.
 */
function passageSentence(
  id: string,
  ground: string,
  sourceCode: string,
  lines: string,
  reason: string,
  status: string,
): string {
  const stood = lines === "" ? "" : ` The lines stood: ${lines}.`;
  const why = reason === "" ? "" : ` ${reason}`;
  const body = `${id} was left unchanged (${ground}). Source: ${sourceCode}.${stood}${why}`;
  const line = status === "" ? body : `${body} ${status}`;
  return /[.!?]$/u.test(line) ? line : `${line}.`;
}

/**
 * One sentence for an accepted no-change: the finding, the ground in plain
 * words, the source file as inline code, and the fixer's reason. A decision
 * quotes the model's reason and the whole lines the passage stands in, then
 * whether this pull request added or changed that file. The reason, the lines
 * and the source are untrusted. The sentence is what a summary and a notice quote.
 */
export function noChangeSentence(
  claim: {
    readonly finding: string;
    readonly ground: NoChangeGround;
    readonly source: string;
    readonly because: string;
    readonly quote?: string;
    readonly lines?: string;
    readonly changedHere?: boolean;
    readonly newHere?: boolean;
    readonly byDecision?: true;
  },
  commandTags: readonly string[],
): string {
  const source = asCode(plainSource(claim.source), commandTags, SOURCE_CAP);
  const id = cleanId(claim.finding);
  const ground = GROUND_WORDS[claim.ground];
  const lines = claim.lines ?? claim.quote;
  if (claim.byDecision === true && lines !== undefined) {
    const stood = fitGuarded(lines.replace(/\s+/gu, " ").trim(), commandTags, LINES_CAP);
    const because = fitGuarded(claim.because.replace(/\s+/gu, " ").trim(), commandTags, REASON_CAP);
    return passageSentence(
      id,
      ground,
      source,
      stood,
      because,
      fileStatus(claim.newHere === true, claim.changedHere === true),
    );
  }
  const because = fitGuarded(claim.because.replace(/\s+/gu, " ").trim(), commandTags, REASON_CAP);
  return oneSentence(id, ground, source, because);
}

/** `body`, then `and N more` when some answers were left out of the field. */
function andMore(body: string, rest: number): string {
  if (rest === 0) return body;
  const suffix = `and ${String(rest)} more`;
  return body === "" ? suffix : `${body} ${suffix}`;
}

/**
 * Why a decision that could not be read stopped. Nothing was judged. Every
 * open blocking finding that fits is named; the rest are counted. A finding
 * whose text could not be read is said so, and is not named here.
 */
export function unansweredDecisionWhy(
  ids: readonly string[],
  unreadable: number,
  maxChars = MAX_NOTICE_FIELD_CHARS,
): string {
  const lead = "Nothing was judged.";
  const unread = unreadable > 0 ? "Some findings could not be read." : "";
  const seen = new Set<string>();
  const sentences: string[] = [];
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    const label = cleanId(id);
    sentences.push(label === "" ? "One finding stays open." : `${label} stays open.`);
  }
  const tail = unread === "" ? "" : ` ${unread}`;
  const fits = (text: string): boolean => text.length > 0 && text.length <= maxChars;
  for (let count = sentences.length; count >= 0; count -= 1) {
    const named = sentences.slice(0, count).join(" ");
    const body = named === "" ? lead : `${lead} ${named}`;
    const text = `${andMore(body, sentences.length - count)}${tail}`;
    if (fits(text)) return text;
  }
  const only = `${andMore(lead, sentences.length)}${tail}`;
  return only.length <= maxChars ? only : only.slice(0, Math.max(0, maxChars));
}

/**
 * The `why` of a no-change notice: every accepted answer, shortened so the
 * field stays within `maxChars` after the outbound guard. All share the room
 * alike. A decision gives up its reason first, then its lines and path, and
 * never the words that say the file was added or changed. A fixer's reason
 * gives its room up before the path. When the shortest text that
 * still names every finding does not fit, as many as fit are named and the
 * rest are counted (`and N more`).
 */
type NamedFact = NoChangeFact & { readonly name?: NamedRef };

interface FactPiece {
  readonly id: string;
  readonly ground: string;
  readonly source: string;
  readonly reason: string;
  readonly lines: string;
  readonly decision: boolean;
  readonly status: string;
  readonly name?: NamedRef;
}

function factPieces(facts: readonly NamedFact[], commandTags: readonly string[]): FactPiece[] {
  return facts.map((fact) => {
    const lines = fact.lines ?? fact.quote;
    return {
      id: cleanId(fact.finding),
      ground: GROUND_WORDS[fact.ground],
      source: plainSource(fact.source),
      reason: fitGuarded(fact.reason.replace(/\s+/gu, " ").trim(), commandTags, REASON_CAP),
      lines: fitGuarded((lines ?? "").replace(/\s+/gu, " ").trim(), commandTags, LINES_CAP),
      decision: fact.byDecision === true && lines !== undefined,
      status: fileStatus(fact.newHere === true, fact.changedHere === true),
      ...(fact.name === undefined ? {} : { name: fact.name }),
    };
  });
}

function factSentence(
  piece: FactPiece,
  commandTags: readonly string[],
  reasonCap: number,
  sourceCap: number,
): string {
  const source = asCode(piece.source, commandTags, sourceCap);
  const clipped = fitGuarded(piece.reason, commandTags, reasonCap);
  // The reason gives its room up first. The lines shrink only after that. The status never does.
  const linesCap = reasonCap > 0 ? LINES_CAP : sourceCap;
  return piece.decision
    ? passageSentence(
        piece.id,
        piece.ground,
        source,
        fitGuarded(piece.lines, commandTags, linesCap),
        clipped,
        piece.status,
      )
    : oneSentence(piece.id, piece.ground, source, clipped);
}

function fieldFits(text: string, commandTags: readonly string[], maxChars: number): boolean {
  if (text.length > maxChars) return false;
  const guarded = guardOutbound(text, { origin: "untrusted", maxChars, commandTags });
  return !guarded.truncated && guarded.text.length <= maxChars;
}

function namesOf(pieces: readonly { readonly name?: NamedRef }[]): NamedRef[] {
  return pieces.flatMap((piece) => (piece.name === undefined ? [] : [piece.name]));
}

/** The no-change sentences, and which findings those sentences name in full. */
function fitNoChange(
  facts: readonly NamedFact[],
  commandTags: readonly string[],
  maxChars: number,
): { readonly text: string; readonly named: readonly NamedRef[] } {
  const pieces = factPieces(facts, commandTags);
  const fits = (text: string): boolean => fieldFits(text, commandTags, maxChars);
  for (const [reasonCap, sourceCap] of ROOM) {
    const text = pieces
      .map((piece) => factSentence(piece, commandTags, reasonCap, sourceCap))
      .join(" ");
    if (fits(text)) return { text, named: namesOf(pieces) };
  }
  const [reasonCap, sourceCap] = ROOM[ROOM.length - 1] ?? [0, 10];
  const sentences = pieces.map((piece) => factSentence(piece, commandTags, reasonCap, sourceCap));
  for (let count = sentences.length - 1; count >= 0; count -= 1) {
    const text = andMore(sentences.slice(0, count).join(" "), sentences.length - count);
    if (fits(text)) return { text, named: namesOf(pieces.slice(0, count)) };
  }
  const only = andMore("", sentences.length);
  return { text: fits(only) ? only : only.slice(0, Math.max(0, maxChars)), named: [] };
}

export function noChangeWhy(
  facts: readonly NoChangeFact[],
  commandTags: readonly string[],
  maxChars = MAX_NOTICE_FIELD_CHARS,
): string {
  return fitNoChange(facts, commandTags, maxChars).text;
}

function answerSentence(item: AnswerFact, commandTags: readonly string[]): string {
  const said = fitGuarded(item.answer.replace(/\s+/gu, " ").trim(), commandTags, 300);
  const id = cleanId(item.finding);
  if (item.reviewer === true) {
    const lead = `${id} was declined and is still to be looked at by its reviewer.`;
    return said === "" ? lead : `${lead} ${said}`;
  }
  return said === "" ? `${id} was ${item.claimed}.` : `${id}: ${said}`;
}

interface NoticeLine {
  readonly text: string;
  readonly name?: NamedRef;
}

/** As many whole lines as fit, then `and N more`. A line only counted is not named. */
function packLines(
  lines: readonly NoticeLine[],
  commandTags: readonly string[],
  maxChars: number,
): { readonly text: string; readonly named: readonly NamedRef[] } {
  if (maxChars <= 0 || lines.length === 0) return { text: "", named: [] };
  const fits = (text: string): boolean => text !== "" && fieldFits(text, commandTags, maxChars);
  for (let count = lines.length; count >= 0; count -= 1) {
    const text = andMore(
      lines
        .slice(0, count)
        .map((line) => line.text)
        .join(" "),
      lines.length - count,
    );
    if (!fits(text)) continue;
    return { text, named: namesOf(lines.slice(0, count)) };
  }
  return { text: "", named: [] };
}

function alreadyTold(
  name: NamedRef | undefined,
  told: readonly { readonly key: string; readonly print?: FindingFingerprint }[],
): boolean {
  if (name === undefined) return false;
  return told.some(
    (item) =>
      item.key === name.key || (item.print !== undefined && sameFinding(item.print, name.print)),
  );
}

/** Untold findings first, so a later notice can name what an earlier one only counted. */
function untoldFirst<T extends { readonly name?: NamedRef }>(
  items: readonly T[],
  told: readonly { readonly key: string; readonly print?: FindingFingerprint }[],
): T[] {
  return [...items].sort(
    (left, right) => Number(alreadyTold(left.name, told)) - Number(alreadyTold(right.name, told)),
  );
}

/**
 * The no-change notice, then the other blocking findings left open, what was
 * answered for them, and, when some could not be read, that fact. The
 * no-change answers keep most of the field. `named` is only what the text
 * names in full.
 */
export function noChangeNoticeWhy(
  facts: readonly NamedFact[],
  answers: readonly (AnswerFact & { readonly name?: NamedRef })[],
  commandTags: readonly string[],
  extra?: {
    readonly open?: readonly { readonly id: string; readonly name: NamedRef }[];
    readonly unreadable?: number;
    readonly told?: readonly { readonly key: string; readonly print?: FindingFingerprint }[];
  },
  maxChars = MAX_NOTICE_FIELD_CHARS,
): { readonly why: string; readonly named: readonly NamedRef[] } {
  const told = extra?.told ?? [];
  const unread = (extra?.unreadable ?? 0) > 0 ? "Some findings could not be read." : "";
  const budget = Math.max(1, maxChars - (unread === "" ? 0 : unread.length + 1));
  const tail = untoldFirst(
    [
      ...answers.map((item): NoticeLine => ({
        text: answerSentence(item, commandTags),
        ...(item.name === undefined ? {} : { name: item.name }),
      })),
      ...(extra?.open ?? []).map((item): NoticeLine => ({
        text: `${cleanId(item.id)} stays open.`,
        name: item.name,
      })),
    ],
    told,
  );
  const reserved = tail.length === 0 ? 0 : Math.min(Math.floor(budget / 2), 400);
  const lead = fitNoChange(untoldFirst(facts, told), commandTags, Math.max(1, budget - reserved));
  const room = budget - lead.text.length - (lead.text === "" ? 0 : 1);
  const packed = packLines(tail, commandTags, Math.max(0, room));
  const body = [lead.text, packed.text].filter((text) => text !== "").join(" ");
  const why = [body, unread].filter((text) => text !== "").join(" ");
  return {
    why: why.length <= maxChars ? why : why.slice(0, maxChars),
    named: [...lead.named, ...packed.named],
  };
}

/** A no-change notice whose key is the set of finding keys its text names. The same set is the same key. */
export function attachNoChangeNotice(
  notice: Notice,
  named: readonly NamedRef[],
  epoch: number,
): Notice {
  if (notice.reason !== "fixer-no-change" || named.length === 0) return notice;
  const keys = [...new Set(named.map((item) => item.key))].sort();
  return { ...notice, distinguish: diffHash(keys.join("\0")), named, epoch };
}

/** One host-written statement per finding: what was claimed and what the host found. */
function statement(claim: JudgedClaim, commandTags: readonly string[]): string {
  if (acceptedNoChange(claim)) return noChangeSentence(claim, commandTags);
  const why = claim.reason === undefined ? "" : ` (${cleanId(claim.reason)})`;
  return `${cleanId(claim.finding)}: claimed ${claim.claimed}, ${claim.judgement}${why}`;
}

/** The effect kind and marker kind of a thread reply. */
const REPLY_MARKER = "fix-reply";

/** The host-written line that ties a reply to its round; the read-back's needle where a forge keeps no markers. */
function checkedAt(newHead: string): string {
  return `Checked by Hail at \`${short(newHead)}\`.`;
}

/** A fix that no test speaks for or against: a comment, a text, a style, or a test that could not run. */
const nothingProved = ({ claimed, judgement }: JudgedClaim): boolean =>
  claimed === "fixed" && (judgement === "unproven" || judgement === "infra-error");

const PERSON_DECIDES =
  "No test proves this fix, so Hail leaves the thread open. If the change is right, a trusted account (by default one with write access) replies here, and then the thread is resolved. Resolving it without a reply is not enough.";

/**
 * Renders a thread reply: a host-written first line, a line naming the head
 * the host checked, the fixer's text through the outbound guard, and (where
 * the forge keeps hidden markers) a marker naming the head and the thread.
 *
 * Invariant: the first line has the canonical form (`JudgedClaim.answer`) only
 * when the thread's own claim stands. Otherwise it starts with `**Hail:**` and
 * says what the host found, so neither a person nor the gate can take the
 * fixer's text for an answer.
 */
export function renderThreadReply(
  reply: { readonly threadId: string; readonly body: string },
  claim: JudgedClaim | null,
  newHead: string,
  settings: Pick<AgentStepSettings, "markerNamespace" | "commandTags">,
): string {
  const guard = (text: string, maxChars: number): string =>
    guardOutbound(text, { origin: "untrusted", maxChars, commandTags: settings.commandTags }).text;
  const said = claim === null ? "" : statement(claim, settings.commandTags);
  const first =
    claim === null
      ? "**Hail:** the fixer gave no disposition for this thread; the reply below is its own and the thread stays open."
      : claim.answer === undefined
        ? `**Hail:** ${said.endsWith(".") ? said : `${said}.`}`
        : guard(claim.answer, 500);
  const marker = replyMarker(reply.threadId, newHead, settings);
  const open = claim !== null && nothingProved(claim) ? [PERSON_DECIDES, ""] : [];
  return [
    first,
    "",
    ...open,
    checkedAt(newHead),
    "",
    guard(reply.body, MAX_REPLY_CHARS),
    ...(marker === null ? [] : ["", marker]),
  ].join("\n");
}

function replyMarker(
  threadId: string,
  newHead: string,
  settings: Pick<AgentStepSettings, "markerNamespace">,
): string | null {
  return settings.markerNamespace === null
    ? null
    : formatMarker(settings.markerNamespace, REPLY_MARKER, { head: newHead, thread: threadId });
}

/**
 * This round's reply in the thread: published, written by one
 * of the bot's own account ids, and carrying the hidden marker for this head
 * and thread. The body is not compared: a forge may normalise text it
 * stores. Where the forge keeps no markers, the host-written line naming the
 * head stands in for one: it differs for every round of the same thread.
 * A round at an unchanged head answers a newer comment, so only a reply after
 * the comment `after`, the newest one the fixer was shown, is this round's.
 */
function published(
  thread: ReviewThread | undefined,
  selfIds: readonly string[],
  needle: string,
  after: string | null,
): ThreadReply | null {
  const replies = thread?.replies ?? [];
  const from = after === null ? 0 : replies.findIndex(({ id }) => id === after) + 1;
  const mine = replies.slice(from).find((reply) => {
    const id = reply.author?.id;
    return (
      reply.published && id !== undefined && selfIds.includes(id) && reply.body.includes(needle)
    );
  });
  return mine ?? null;
}

/**
 * Posts the fixer's thread replies and resolves the threads that earned it.
 *
 * Invariants:
 * - The agent never replies or resolves: the host posts each reply once,
 *   through the kit's `effect()` (ownership, lease, shadow mode), after the
 *   outbound guard. A reply counts as posted only when it is read back as
 *   written by the bot's own account id.
 * - A thread is resolved only when the fixer asked, the disposition naming
 *   THAT thread held (`claimOfThread`), the reply has the canonical form, it
 *   was read back as published, and the repository lets the host resolve that
 *   thread. A reply to a thread the host does not know, or one already
 *   resolved, is dropped.
 * - Only a thread in `readable` is answered: the fixer never saw the text of
 *   another. One it saw only in part is answered and left open.
 * - An answer is recorded only after its reply was read back: a verified claim
 *   for its thread (`recordVerifiedFix`), a decline or a deferral for that very
 *   reply (`recordSettledReply`). A crash in between leaves the thread
 *   unanswered.
 * - Hail never overrules what the fixer did not see. When somebody whose word
 *   counts wrote or changed something before the reply that the fixer was not
 *   shown (`saysMoreThanShown`), nothing is recorded. The thread is read again
 *   right before the resolve, and such a text anywhere in it leaves it open.
 * - One reply per round, and one resolve per newest reply, so a thread that
 *   was opened again can be answered and resolved again.
 * - In shadow mode nothing is sent: the reply and the resolve it would have
 *   earned are both logged as `effect.would`.
 *
 * @returns how many threads were resolved.
 */
export async function answerThreads(...args: ThreadAnswers): Promise<number> {
  const count = { resolved: 0 };
  try {
    await answerEach(count, ...args);
  } catch (error) {
    if (error instanceof OffFoundError) throw error;
    // Withdrawn while a reply waited for its turn: it was not sent, and nothing more is.
    if (!(error instanceof ConsentWithdrawnError)) throw error;
    args[1].ctx.log.event("fix.reply.dropped", { reason: "no-consent" });
  }
  return count.resolved;
}

type ThreadAnswers = [
  deps: AgentStepDeps,
  to: FixAudience,
  result: Pick<CheckedFixResult, "threadReplies">,
  findingIds: readonly string[],
  judged: readonly JudgedClaim[],
  settings: AgentStepSettings,
  fix: FixSettings,
  readable: readonly FixThread[],
];

async function answerEach(
  count: { resolved: number },
  ...[deps, to, result, findingIds, judged, settings, fix, readable]: ThreadAnswers
): Promise<void> {
  const { ctx, scope, threadKey, newHead } = to;
  const { host, pr } = scope;
  const selfIds = deps.kit.self(scope.repo.forgeId).accountIds.filter((id) => id !== "");
  if (result.threadReplies.length === 0) return;
  const wanted = async (): Promise<void> => {
    await stopIfOff(deps.kit, ctx, scope, threadKey);
    await requireConsent(deps.kit, pr);
  };
  const open = new Map(
    (await host.threads.list(pr))
      .filter((thread) => !thread.resolved)
      .map((thread) => [thread.id, thread]),
  );
  for (const reply of result.threadReplies.slice(0, MAX_REPLIES)) {
    const thread = open.get(reply.threadId);
    const seen = readable.find((item) => item.id === reply.threadId);
    if (thread === undefined || seen === undefined) {
      const reason = thread === undefined ? "unknown-or-resolved-thread" : "withheld-thread";
      ctx.log.event("fix.reply.dropped", { reason });
      continue;
    }
    const claim = claimOfThread(thread.id, findingIds, judged);
    const text = renderThreadReply(reply, claim, newHead, settings);
    const needle = replyMarker(thread.id, newHead, settings) ?? checkedAt(newHead);
    const after = newestShown(seen.shown);
    /** The thread as it is now, null when it is not there, or `unread`. */
    const readNow = async (): Promise<ReviewThread | null | "unread"> => {
      try {
        return (await host.threads.list(pr)).find((item) => item.id === thread.id) ?? null;
      } catch {
        return "unread";
      }
    };
    const replyKey = {
      ...{ threadKey, kind: THREAD_REPLY_EFFECT, head: newHead, text },
      key: `${newHead}:${thread.id}${after === null ? "" : `:${after}`}`,
    };
    const replied = await effect(
      ...([deps.kit, ctx, scope, replyKey] as const),
      () => host.threads.reply(pr, thread.id, text),
      async () => {
        // A read that fails throws: it does not say that the reply is missing.
        const now = (await host.threads.list(pr)).find((item) => item.id === thread.id);
        if (published(now, selfIds, needle, after) !== null) return { happened: true };
        await requireAbsent(deps.kit, replyKey);
        return { happened: false };
      },
      wanted,
    );
    if (replied.status === "not-owned") throw ownershipLost();
    // In shadow mode no reply exists to read back; the resolve it would earn is logged the same way.
    const shadow = replied.status === "shadowed";
    const back = await readNow();
    const read = back === null || back === "unread" ? null : back;
    const posted = shadow || read === null ? null : published(read, selfIds, needle, after);
    const id = posted?.id;
    // Without a reply (shadow mode) every text counts. After a reply the gate judges by itself.
    const heard =
      read !== null &&
      (shadow || posted !== null) &&
      !(await saysMoreThanShown(deps.kit, scope, threadKey, read, seen.shown, id));
    if (heard && claim?.sha !== undefined && claim.test !== undefined) {
      const { sha: commit, test } = claim;
      const at = { threadKey, thread: thread.id, head: newHead };
      await recordVerifiedFix(deps.kit, scope, { ...at, commit, test });
    }
    if (heard && claim?.answer !== undefined && claim.claimed !== "fixed" && id !== undefined) {
      const about = { thread: thread.id, reply: id, head: newHead };
      await recordSettledReply(deps.kit, scope, threadKey, about);
    }
    const decision = decideThreadResolution({
      requested: reply.resolves,
      claim: resolutionClaim(claim),
      replyPublished: shadow || (back === "unread" ? null : posted !== null),
    });
    const canResolve = host.threads.setResolved !== undefined;
    const canonical = claim?.answer !== undefined;
    const allowed = seen.settles && fix.mayResolveThread(thread) && canResolve;
    if (!decision.resolve || !canonical || !allowed) {
      ctx.log.event("fix.thread.left-open", {
        reason: !decision.resolve
          ? decision.reason
          : canonical
            ? seen.settles
              ? "not-resolvable-by-host"
              : "text-withheld"
            : "reply-not-canonical",
      });
      continue;
    }
    // Read once more: somebody may have written since the reply was posted.
    const last = heard ? await readNow() : null;
    if (
      last === null ||
      last === "unread" ||
      (await saysMoreThanShown(deps.kit, scope, threadKey, last, seen.shown))
    ) {
      ctx.log.event("fix.thread.left-open", {
        reason: last === "unread" ? "not-read-again" : "comment-not-shown",
      });
      continue;
    }
    const newest = last.replies.findLast(({ published: out }) => out)?.id;
    const key = newest === undefined ? thread.id : `${thread.id}:${newest}`;
    const done = await effect(
      deps.kit,
      ctx,
      scope,
      { threadKey, kind: THREAD_RESOLVE_EFFECT, key, head: newHead },
      async () => {
        await host.threads.setResolved?.(pr, thread.id, true);
      },
      async () => {
        const threads = await host.threads.list(pr);
        return { happened: threads.find((item) => item.id === thread.id)?.resolved === true };
      },
      wanted,
    );
    if (done.status === "not-owned") throw ownershipLost();
    if (writeModeOf(host, scope.repo) === "shadow") {
      // Per round: the row above names the thread only, and stands from an earlier round too.
      const would = { threadKey, kind: WOULD_RESOLVE_EFFECT, key: `${newHead}:${thread.id}` };
      await markDone(deps.kit, scope, { ...would, head: newHead });
    }
    if (done.status === "shadowed") continue;
    if (done.status === "already" && !last.resolved) {
      // Hail resolved it after this very reply, and somebody opened it again since.
      ctx.log.event("fix.thread.left-open", { reason: "opened-again" });
      continue;
    }
    count.resolved += 1;
  }
}

/** The first line of a fix summary; also how a posted summary is found again. */
export function fixHeading(newHead: string, pushed = true): string {
  return pushed
    ? `**Fix pushed as \`${short(newHead)}\`**`
    : `**Fix round at \`${short(newHead)}\`: nothing to push**`;
}

/**
 * Renders the fix summary. The fixer's own summary is model text and passes
 * the outbound guard; each disposition line is host-written from the host's
 * judgement, so the comment says what was verified, not what was claimed.
 */
export function renderFixSummary(
  newHead: string,
  summary: string,
  judged: readonly JudgedClaim[],
  unanswered: readonly string[],
  settings: AgentStepSettings,
  pushed = true,
  checks: CheckNotes = {},
  leftOpen: readonly NoChangeFact[] = [],
): string {
  const id = cleanId;
  const lines = [
    fixHeading(newHead, pushed),
    "",
    guardOutbound(summary.trim(), {
      origin: "untrusted",
      maxChars: 2_000,
      commandTags: settings.commandTags,
    }).text,
  ];
  if (judged.length > 0 || leftOpen.length > 0) lines.push("", "What the host found:");
  for (const claim of judged) lines.push(`- ${statement(claim, settings.commandTags)}`);
  for (const fact of leftOpen) {
    lines.push(`- ${noChangeSentence({ ...fact, because: fact.reason }, settings.commandTags)}`);
  }
  if (unanswered.length > 0) {
    lines.push("", `Not answered by the fixer: ${unanswered.map(id).join(", ")}`);
  }
  lines.push(...checkNotes(checks, settings));
  return lines.join("\n");
}

/**
 * Posts the fix summary once per pushed head through the kit's `postOnce`:
 * consent re-read, ownership and lease fenced, an unknown outcome settled by
 * reading the bot's own comment back.
 */
export async function postFixSummary(
  deps: AgentStepDeps,
  to: FixAudience,
  body: string,
  pushed = true,
): Promise<PostResult> {
  const needle = fixHeading(to.newHead, pushed);
  const posted = await postOnce(deps.kit, to.ctx, to.scope, {
    threadKey: to.threadKey,
    effectKind: FIX_POST_EFFECT,
    effectKey: to.newHead,
    head: to.newHead,
    body,
    isThisPost: (comment) => comment.body.includes(needle),
  });
  if (posted === "not-owned") throw ownershipLost();
  return posted;
}

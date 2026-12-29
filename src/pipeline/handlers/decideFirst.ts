/**
 * The read-only decision before a fix (`fix.decide_first`). One call for every
 * blocking finding that is not a check, on the fixer's agent, in a read-only
 * checkout. A withhold is a no-change fact on the left-open row. The call is
 * not a fix round and not a fixer retry.
 *
 * An answer that arrives and cannot be read is asked once more, in this
 * checkout, inside the step's own time limit. That second question is stored
 * before it is asked, so a crash or a later job does not ask it again. Still
 * unreadable, or out of time: one notice, no fixer, and no decision fact.
 * No answer at all (no capacity, a pause, a refused ticket) waits like any
 * other agent step, and so does a checkout or launch failure. Nothing is
 * handed to the fixer because the decision failed. An abort, a lost lease
 * and withdrawn consent propagate. The round of a person's fix or retry
 * command skips the step. A decision fact from before that request is not
 * used again.
 */
import type { OutcomeWithFollowUps } from "../../core/followUps.js";
import { LeaseLostError, RunnersPausedError, TransientError } from "../../core/types.js";
import type { HandlerContext, JsonObject, Logger } from "../../core/types.js";
import type { ChangedFile, PullRequest } from "../../forge/types.js";
import { exhaustionEventFor } from "../../runners/breakers.js";
import type { RunResult } from "../../runners/types.js";
import { judgeDecision, parseDecision } from "../protocol/decision.js";
import type { DecisionParse } from "../types.js";
import { extractResultBlock } from "../protocol/extract.js";
import { sameFinding } from "../types.js";
import type { DecisionFile, FindingFingerprint, ParsedResult } from "../types.js";
import { NoAgentNowError, openTicket, runTicket } from "./agentTurn.js";
import type { Ticket, TurnInput } from "./agentTurn.js";
import { noticeKey } from "../notices.js";
import { NOTICE_EFFECT, TERMINAL_NOTICE_EFFECT } from "./common.js";
import type { Scope } from "./common.js";
import { renderDecisionPrompt } from "./decidePrompt.js";
import { decisionStands, latestDecisionEpoch, namesTold } from "./decisionCut.js";
import type { ToldName } from "./decisionCut.js";
import { describeEffect, markDone, standingRow } from "./effect.js";
import {
  attachNoChangeNotice,
  everyBlockingTold,
  leftOpenDetail,
  leftOpenKey,
  noChangeNoticeWhy,
  noChangeWhat,
  storedLeftOpen,
  unansweredDecisionWhy,
} from "./fixAfter.js";
import type {
  NamedRef,
  NoChangeFact,
  StoredDecided,
  StoredLeftOpen,
  StoredNoChange,
} from "./fixAfter.js";
import type { FixSettings } from "./fixPorts.js";
import { LEFT_OPEN_EFFECT } from "./fixWork.js";
import { fixTurn } from "./fixRound.js";
import { tagHint } from "../notices.js";
import type { NoticeContext } from "../notices.js";
import type { AgentStepDeps, Checkout, RoleSettings } from "./ports.js";
import { readConsentOrRetry, ConsentWithdrawnError } from "./post.js";
import { repairPrompt } from "./reviewPrompt.js";
import type { StoredFinding } from "./reviewPrompt.js";
import { diffHash } from "./reviewedBase.js";
import { watchRuns } from "./runWatch.js";
import { refusalStop, stopNotice, stopWith, withoutConsent } from "./shared.js";
import { waitNotices } from "./pausedNotice.js";

/**
 * The second question for one finding set, decision epoch and Spec hash was
 * stored at this head. A later job does not ask it again. Cleared when that
 * question is answered, or when it never ran and the job will wait.
 */
export const FIX_DECISION_UNANSWERED_EFFECT = "fix-decision-unanswered";

/** The one notice for a decision that gave no answer the host could read. */
const DECISION_UNANSWERED = "decision-unanswered";

/** What the fix handler needs the step to decide, and what it does with the answer. */
export interface DecideFirstRequest {
  readonly ctx: HandlerContext;
  readonly scope: Scope;
  readonly threadKey: string;
  readonly pull: PullRequest;
  readonly headSha: string;
  readonly fix: FixSettings;
  /** What the fixer would get. A finding answered at this head may be left out already. */
  readonly findings: readonly StoredFinding[];
  /** Every finding that is open at this head, answered or not. */
  readonly open: readonly StoredFinding[];
  readonly blockingIds: readonly string[];
  readonly files: readonly ChangedFile[];
  readonly specLines: readonly string[];
  readonly asksAgain: boolean;
  /** This fixer job is the round of a `bot:fix` or `bot:retry`. The step does not run. */
  readonly skipForRequest: boolean;
  /** External findings already declined. They block, and a notice has to name them. */
  readonly declined: readonly StoredFinding[];
  /** External findings whose text could not be read. Silence is never right while this is above zero. */
  readonly unreadable: number;
  readonly at: NoticeContext;
  readonly commandTags: readonly string[];
  readonly actions: readonly string[];
  readonly fixRuns: Readonly<Record<string, number>>;
  readonly authorTrusted: boolean;
  readonly raisedBy: () => readonly string[];
}

/** The fixer runs, without the withheld findings. A carried answer is one of them. */
export interface DecideGo {
  readonly kind: "go";
  readonly findings: readonly StoredFinding[];
  readonly withheld: readonly NoChangeFact[];
}

/** The fixer does not run. */
export interface DecideStop {
  readonly kind: "stop";
  readonly outcome: OutcomeWithFollowUps;
}

export type DecideResult = DecideGo | DecideStop;

/** A stored withhold that can be carried: it names the head, the spec and the files. */
interface HeldFact {
  readonly fact: NoChangeFact & {
    readonly at: string;
    readonly spec: string;
    readonly print: FindingFingerprint;
    readonly quoted: readonly string[];
  };
}

function isCheckFinding(id: string): boolean {
  return id.startsWith("check:");
}

function propagates(error: unknown): boolean {
  if (error instanceof LeaseLostError) return true;
  if (error instanceof ConsentWithdrawnError) return true;
  if (error instanceof RunnersPausedError) return true;
  return error instanceof Error && error.name === "AbortError";
}

function abortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  const error = new Error("The operation was aborted");
  error.name = "AbortError";
  return error;
}

function skip(log: Logger, head: string, why: string): void {
  log.event("fix.decide.skipped", { head, reason: why });
}

/**
 * Whether this call will ask, carry or stop: the setting is on, a blocking
 * finding is not a check, and nobody has asked for a fix. The fixer leaves
 * the merge queue first in that case.
 */
export function decisionEngages(
  enabled: boolean,
  findings: readonly { readonly id: string }[],
  blockingIds: readonly string[],
  asksAgain: boolean,
): boolean {
  if (!enabled || asksAgain) return false;
  return findings.some(
    (finding) => blockingIds.includes(finding.id) && !isCheckFinding(finding.id),
  );
}

function go(
  findings: readonly StoredFinding[],
  headSha: string,
  withheld: readonly NoChangeFact[] = [],
): DecideGo {
  const drop = new Set(withheld.flatMap((fact) => (fact.key === undefined ? [] : [fact.key])));
  return {
    kind: "go",
    findings:
      drop.size === 0
        ? findings
        : findings.filter((finding) => !drop.has(leftOpenKey(headSha, finding))),
    withheld,
  };
}

/**
 * Facts from this head's row that a read-only decision withheld, for these
 * findings only. By the ledger key: a later review may give the same id to
 * another finding, and that one was never asked about.
 */
function withheldHere(
  stored: StoredLeftOpen | null,
  headSha: string,
  findings: readonly StoredFinding[],
  spec: string,
  latest: number,
): NoChangeFact[] {
  const keys = new Set(findings.map((finding) => leftOpenKey(headSha, finding)));
  return (stored?.noChange ?? []).filter(
    (fact) =>
      fact.byDecision === true &&
      keys.has(fact.key) &&
      decisionStands(fact.spec, fact.epoch, spec, latest),
  );
}

/**
 * Answered at this head, by ledger key. A decision answer counts only while
 * its `Spec:` hash still matches. A fixer that already left the finding open
 * counts without one. A stale decision answer does not.
 */
function alreadyAnswered(
  stored: StoredLeftOpen | null,
  finding: StoredFinding,
  headSha: string,
  spec: string,
  latest: number,
): boolean {
  const key = leftOpenKey(headSha, finding);
  const withheld = (stored?.noChange ?? []).find(
    (fact) => fact.key === key && fact.byDecision === true,
  );
  const decided = (stored?.decided ?? []).find((item) => item.key === key);
  if (withheld !== undefined || decided !== undefined) {
    const holds =
      (withheld !== undefined && decisionStands(withheld.spec, withheld.epoch, spec, latest)) ||
      (decided !== undefined && decisionStands(decided.spec, decided.epoch, spec, latest));
    return holds;
  }
  return (stored?.keys ?? []).includes(key);
}

/** `fresh` replaces an older fact for the same ledger key. */
function mergeFacts(
  fresh: readonly NoChangeFact[],
  older: readonly NoChangeFact[],
): NoChangeFact[] {
  const keys = new Set(fresh.flatMap((fact) => (fact.key === undefined ? [] : [fact.key])));
  return [...older.filter((fact) => fact.key === undefined || !keys.has(fact.key)), ...fresh];
}

/** The role's idle limit, never longer than this step's own time limit. */
function decisionSettings(settings: RoleSettings, timeoutMs: number): RoleSettings {
  const idle = settings.idleTimeoutMs;
  return {
    ...settings,
    timeoutMs,
    idleTimeoutMs: idle === undefined ? timeoutMs : Math.min(idle, timeoutMs),
  };
}

function unique(paths: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const path of paths) {
    if (path === "" || seen.has(path)) continue;
    seen.add(path);
    out.push(path);
  }
  return out;
}

async function load(
  deps: AgentStepDeps,
  threadKey: string,
  headSha: string,
  spec: string,
  latest: number,
): Promise<{ readonly here: StoredLeftOpen | null; readonly held: readonly HeldFact[] }> {
  const rows = await deps.kit.effects.list(LEFT_OPEN_EFFECT, { threadKey });
  const held: HeldFact[] = [];
  let here: StoredLeftOpen | null = null;
  for (const row of rows) {
    if (row.state !== "confirmed") continue;
    const stored = storedLeftOpen(row.detail);
    if (stored === null) continue;
    if (row.key === headSha) here = stored;
    for (const fact of stored.noChange ?? []) {
      if (fact.byDecision !== true || fact.at === undefined || fact.spec === undefined) continue;
      if (!decisionStands(fact.spec, fact.epoch, spec, latest)) continue;
      if (fact.print === undefined || fact.quoted === undefined || fact.quoted.length === 0) {
        continue;
      }
      held.push({
        fact: {
          ...fact,
          at: fact.at,
          spec: fact.spec,
          print: fact.print,
          quoted: fact.quoted,
        },
      });
    }
  }
  return { here, held };
}

async function sameBlob(
  checkout: Checkout,
  thenCommit: string,
  nowCommit: string,
  path: string,
): Promise<boolean> {
  try {
    const [thenBlob, nowBlob] = await Promise.all([
      checkout.blobAt(thenCommit, path),
      checkout.blobAt(nowCommit, path),
    ]);
    return thenBlob !== null && thenBlob === nowBlob;
  } catch (error) {
    if (propagates(error)) throw error;
    return false;
  }
}

async function bytesMatch(
  checkout: Checkout,
  held: HeldFact,
  finding: StoredFinding,
  headSha: string,
): Promise<boolean> {
  const path = finding.fingerprint.path;
  if (path !== null && !(await sameBlob(checkout, held.fact.at, headSha, path))) return false;
  for (const quoted of held.fact.quoted) {
    if (!(await sameBlob(checkout, held.fact.at, headSha, quoted))) return false;
  }
  return true;
}

async function confirmCarry(
  request: DecideFirstRequest,
  checkout: Checkout,
  pending: readonly StoredFinding[],
  held: readonly HeldFact[],
  spec: string,
): Promise<NoChangeFact[]> {
  const { headSha } = request;
  const carried: NoChangeFact[] = [];
  for (const finding of pending) {
    for (const item of held) {
      if (item.fact.at === headSha || item.fact.spec !== spec) continue;
      if (!sameFinding(item.fact.print, finding.fingerprint)) continue;
      if (!(await bytesMatch(checkout, item, finding, headSha))) continue;
      // The files match, so the fact now belongs to this head. Whether it was told is a posted notice, not the fact.
      carried.push({
        ...item.fact,
        finding: finding.id,
        at: headSha,
        key: leftOpenKey(headSha, finding),
        print: finding.fingerprint,
      });
      break;
    }
  }
  return carried;
}

/** Writes carried facts onto this head the same way a withhold is written. */
async function storeCarried(
  deps: AgentStepDeps,
  request: DecideFirstRequest,
  facts: readonly NoChangeFact[],
): Promise<void> {
  const stamped: StoredNoChange[] = [];
  for (const fact of facts) {
    if (fact.key !== undefined) {
      stamped.push({ ...fact, key: fact.key });
      continue;
    }
    const finding = request.findings.find((item) => item.id === fact.finding);
    if (finding === undefined) continue;
    stamped.push({ ...fact, key: leftOpenKey(request.headSha, finding) });
  }
  if (stamped.length === 0) return;
  await storeAnswers(deps, request, stamped, []);
}

async function filesAt(
  checkout: Checkout,
  headSha: string,
  paths: readonly string[],
  changed: readonly ChangedFile[],
): Promise<DecisionFile[]> {
  const baseSha = await checkout.mergeBase();
  const files: DecisionFile[] = [];
  for (const path of paths) {
    const head = await checkout.readAt(headSha, path);
    // An unknown merge base is unreadable. It is not a file that was absent.
    const base =
      baseSha === "unknown"
        ? { kind: "unreadable" as const }
        : await checkout.readAt(baseSha, path);
    files.push({
      path,
      head: head.kind === "text" ? head.text : null,
      base: base.kind === "text" ? base.text : null,
      newHere: base.kind === "absent" && head.kind === "text",
      changedHere: changed.some((file) => file.path === path || file.previousPath === path),
    });
  }
  return files;
}

function roundRow(threadKey: string, headSha: string) {
  return { threadKey, kind: LEFT_OPEN_EFFECT, head: headSha, key: headSha };
}

async function storeAnswers(
  deps: AgentStepDeps,
  request: DecideFirstRequest,
  withheld: readonly StoredNoChange[],
  decided: readonly StoredDecided[],
): Promise<void> {
  const { scope, threadKey, headSha } = request;
  const row = roundRow(threadKey, headSha);
  const standing = await standingRow(deps.kit, scope, row);
  const previous = standing?.state === "confirmed" ? storedLeftOpen(standing.detail) : null;
  const detail = leftOpenDetail(
    previous,
    withheld.map((fact) => fact.key),
    [],
    withheld,
    [],
    decided,
  );
  if (standing?.state === "confirmed") {
    await describeEffect(deps.kit, scope, row, detail);
    return;
  }
  await markDone(deps.kit, scope, row, detail);
}

/**
 * Every open blocking finding was named in a posted notice. The terminal row
 * still stands, so the loop does not run again, and it names no finding.
 */
async function quiet(deps: AgentStepDeps, request: DecideFirstRequest): Promise<DecideStop> {
  const { scope, threadKey, headSha } = request;
  await markDone(
    deps.kit,
    scope,
    { threadKey, kind: TERMINAL_NOTICE_EFFECT, key: headSha, head: headSha },
    { reason: "fixer-no-change" },
  );
  return {
    kind: "stop",
    outcome: {
      kind: "done",
      reason: "fixer-no-change",
      summary: "stopped: fixer-no-change, already told",
      followUps: [],
    },
  };
}

function noticeNameOf(
  request: DecideFirstRequest,
  id: string,
  key: string | undefined,
): NamedRef | undefined {
  const pool = [...request.open, ...request.declined];
  const byKey =
    key === undefined ? undefined : pool.find((item) => leftOpenKey(request.headSha, item) === key);
  if (byKey !== undefined)
    return { key: leftOpenKey(request.headSha, byKey), print: byKey.fingerprint };
  const matches = pool.filter((item) => item.id === id);
  const finding = matches.length === 1 ? matches[0] : undefined;
  if (finding === undefined) return undefined;
  return { key: leftOpenKey(request.headSha, finding), print: finding.fingerprint };
}

function withheldStop(
  request: DecideFirstRequest,
  facts: readonly NoChangeFact[],
  told: readonly ToldName[],
  latest: number,
): DecideStop {
  const namedFacts = facts.map((fact): NoChangeFact & { readonly name?: NamedRef } => {
    const name = noticeNameOf(request, fact.finding, fact.key);
    return name === undefined ? fact : { ...fact, name };
  });
  const covered = new Set(
    namedFacts.flatMap((fact) => (fact.name === undefined ? [] : [fact.name.key])),
  );
  const blocking = request.open.filter((finding) => request.blockingIds.includes(finding.id));
  const open = [...blocking, ...request.declined]
    .filter((finding) => !covered.has(leftOpenKey(request.headSha, finding)))
    .map((finding) => ({
      id: finding.id,
      name: { key: leftOpenKey(request.headSha, finding), print: finding.fingerprint },
    }));
  const { why, named } = noChangeNoticeWhy(namedFacts, [], request.commandTags, {
    open,
    unreadable: request.unreadable,
    told,
  });
  const notice = attachNoChangeNotice(
    stopNotice(
      "gate-blocked",
      request.at,
      { reason: "fixer-no-change", what: noChangeWhat(facts), why },
      request.actions,
    ),
    named,
    latest,
  );
  return {
    kind: "stop",
    outcome: stopWith(notice, "a read-only look left a finding unchanged"),
  };
}

/**
 * Withheld blocking findings stop the fixer. The stop is silent only when a
 * posted notice named every finding that is open and blocks, and nothing was
 * unreadable. A check that remains is still the fixer's work.
 */
async function finish(
  deps: AgentStepDeps,
  request: DecideFirstRequest,
  withheld: readonly NoChangeFact[],
): Promise<DecideResult> {
  const kept = go(request.findings, request.headSha, withheld);
  const blockingLeft = kept.findings.some((finding) => request.blockingIds.includes(finding.id));
  if (!blockingLeft && withheld.length > 0) {
    const latest = await latestDecisionEpoch(deps.kit, request.scope, request.threadKey);
    const told = await namesTold(deps.kit, request.scope, request.threadKey, latest);
    const blocking = request.open.filter((finding) => request.blockingIds.includes(finding.id));
    if (
      everyBlockingTold(
        { findings: blocking, declined: request.declined, unreadable: request.unreadable },
        told,
        request.headSha,
      )
    ) {
      return quiet(deps, request);
    }
    return withheldStop(request, withheld, told, latest);
  }
  return kept;
}

interface Asked {
  readonly ctx: HandlerContext;
  readonly checkout: Checkout;
  readonly turn: TurnInput;
  readonly toAsk: readonly StoredFinding[];
  /** Withheld facts already stored at this head, including a carry from an earlier one. */
  readonly baseline: readonly NoChangeFact[];
  /** How many of `baseline` were carried from an earlier head on this call. */
  readonly carried: number;
  readonly nonce: string;
  readonly spec: string;
  readonly latest: number;
  readonly processLeft: { current: boolean };
  readonly unanswered: UnansweredStamp;
  /** Finding ids still missing after a readable first block. */
  readonly repairIds?: readonly string[];
}

async function judgeAsked(
  deps: AgentStepDeps,
  request: DecideFirstRequest,
  asked: Asked,
  result: RunResult,
  previous?: DecisionParse,
): Promise<DecideResult> {
  const { ctx, toAsk, baseline, nonce, spec } = asked;
  const { headSha } = request;
  const current = parseDecision(result.finalMessage, {
    nonce,
    findingIds: toAsk
      .filter((finding) => asked.repairIds === undefined || asked.repairIds.includes(finding.id))
      .map((finding) => finding.id),
  });
  const parsed: DecisionParse =
    previous === undefined
      ? current
      : {
          findings: [
            ...previous.findings.filter((item) => item.decision.kind === "answer"),
            ...current.findings,
          ],
        };
  const stillMissing = parsed.findings.filter((item) => item.decision.kind === "none");
  if (stillMissing.length > 0) {
    return stopUnanswered(deps, request, "invalid", asked.unanswered);
  }
  const paths = unique(
    parsed.findings.flatMap((item) =>
      item.decision.kind === "answer"
        ? item.decision.answer.evidence.map((passage) => passage.source.trim())
        : [],
    ),
  );
  // A file that cannot be read is a failure of the step, not a reason to edit.
  const read = await filesAt(asked.checkout, headSha, paths, request.files);
  const withheld: StoredNoChange[] = [];
  const decided: StoredDecided[] = [];
  let wrong = 0;
  for (const item of parsed.findings) {
    const finding = toAsk.find((one) => one.id === item.id);
    if (finding === undefined) continue;
    const key = leftOpenKey(headSha, finding);
    if (item.decision.kind === "answer" && item.decision.answer.wrong) {
      wrong += 1;
      ctx.log.event("fix.decide.wrong", { id: item.id, head: headSha });
    }
    const judgement =
      item.decision.kind === "answer" ? judgeDecision(item.decision.answer, read) : null;
    const first = judgement?.withheld === true ? judgement.passages[0] : undefined;
    if (judgement?.withheld !== true || first === undefined) {
      const saidWrong = item.decision.kind === "answer" && item.decision.answer.wrong;
      decided.push({
        key,
        finding: item.id,
        spec,
        epoch: asked.latest,
        ...(saidWrong ? { wrong: true } : {}),
      });
      continue;
    }
    const quoted = unique(judgement.passages.map((passage) => passage.source));
    const fact: StoredNoChange = {
      ...{ key, finding: item.id, ground: judgement.ground, source: first.source },
      ...{
        reason: judgement.reason,
        quote: first.quote,
        lines: first.lines,
        changedHere: first.changedHere,
      },
      ...(first.newHere ? { newHere: true } : {}),
      ...{
        byDecision: true,
        at: headSha,
        quoted,
        spec,
        print: finding.fingerprint,
        epoch: asked.latest,
      },
      ...(item.decision.kind === "answer" && item.decision.answer.wrong ? { wrong: true } : {}),
    };
    withheld.push(fact);
    ctx.log.event("fix.decide.withheld", {
      id: item.id,
      ground: fact.ground,
      file: fact.source,
      chars: first.quote.length,
      hash: diffHash(first.quote),
    });
  }
  await storeAnswers(deps, request, withheld, decided);
  ctx.log.event("fix.decide.done", {
    head: headSha,
    asked: toAsk.length,
    withheld: withheld.length,
    wrong,
    durationMs: result.durationMs,
    carried: asked.carried,
  });
  const consent = await readConsentOrRetry(deps.kit, request.scope.pr);
  if (!consent.granted) return { kind: "stop", outcome: withoutConsent(consent) };
  return finish(deps, request, mergeFacts(withheld, baseline));
}

type BlockFailure = Extract<ParsedResult<unknown>, { ok: false }>;

/** Wall time and reported run time, so the second question stays inside the step's limit. */
interface BudgetClock {
  readonly budget: number;
  readonly startedAt: number;
  usedMs: number;
}

interface AskScene {
  readonly deps: AgentStepDeps;
  readonly request: DecideFirstRequest;
  readonly asked: Asked;
  readonly clock: BudgetClock;
}

type Shot = { readonly kind: "ran" | "timeout"; readonly result: RunResult } | "again";

type FirstAsk =
  | { readonly kind: "ran" | "timeout"; readonly result: RunResult }
  | { readonly kind: "refused"; readonly outcome: OutcomeWithFollowUps }
  | { readonly kind: "model" };

type RepairShot =
  | { readonly kind: "read"; readonly result: RunResult }
  | { readonly kind: "unread"; readonly why: BlockFailure["why"] }
  | { readonly kind: "timeout" }
  | { readonly kind: "halted" }
  | { readonly kind: "refused"; readonly outcome: OutcomeWithFollowUps };

interface UnansweredStamp {
  readonly keys: readonly string[];
  readonly epoch: number;
  readonly spec: string;
}

function unansweredKey(request: DecideFirstRequest, stamp: UnansweredStamp) {
  const { threadKey, headSha } = request;
  const set = diffHash([...stamp.keys].sort().join("\0"));
  return {
    threadKey,
    kind: FIX_DECISION_UNANSWERED_EFFECT,
    key: `${headSha}:${stamp.epoch}:${stamp.spec}:${set}`,
    head: headSha,
  };
}

function storedUnansweredStamp(detail: JsonObject | null): UnansweredStamp | null {
  const keys = detail?.["keys"];
  const epoch = detail?.["epoch"];
  const spec = detail?.["spec"];
  if (
    !Array.isArray(keys) ||
    !keys.every((key) => typeof key === "string") ||
    typeof epoch !== "number" ||
    typeof spec !== "string"
  )
    return null;
  return { keys, epoch, spec };
}

/** A failure the worker waits out. A crash, an abort and a lost lease are not. */
function canWait(error: unknown): boolean {
  return error instanceof TransientError || error instanceof RunnersPausedError;
}

function timeLeft(scene: AskScene): number {
  const wall = scene.request.ctx.clock.now().getTime() - scene.clock.startedAt;
  const spent = Number.isFinite(wall) ? Math.max(scene.clock.usedMs, wall) : scene.clock.usedMs;
  return scene.clock.budget - spent;
}

function take(scene: AskScene, result: RunResult): void {
  if (Number.isFinite(result.durationMs) && result.durationMs > 0) {
    scene.clock.usedMs += result.durationMs;
  }
}

function modelAllowed(request: DecideFirstRequest, ticket: Ticket): boolean {
  return request.fix.decideFirst.models.includes(ticket.model ?? "");
}

function openBlockingIds(request: DecideFirstRequest): string[] {
  const seen = new Set<string>();
  const ids: string[] = [];
  const add = (id: string): void => {
    if (seen.has(id)) return;
    seen.add(id);
    ids.push(id);
  };
  for (const finding of request.open) {
    if (request.blockingIds.includes(finding.id)) add(finding.id);
  }
  for (const finding of request.declined) add(finding.id);
  return ids;
}

function detailWhy(detail: JsonObject | null | undefined): string {
  const why = detail?.["why"];
  return typeof why === "string" && why !== "" ? why : "missing";
}

async function dropTicket(deps: AgentStepDeps, ticket: Ticket): Promise<void> {
  await deps.budget.release(ticket.reservationId);
  await deps.runs.finish(ticket.runId, { state: "exited", exitCode: null, failure: null });
}

async function forgetUnanswered(deps: AgentStepDeps, request: DecideFirstRequest): Promise<void> {
  await deps.kit.effects.clearHead(
    request.threadKey,
    FIX_DECISION_UNANSWERED_EFFECT,
    request.headSha,
  );
}

/** What tells the notice of one set of findings from that of another at the same head. */
const unansweredMark = (stamp: UnansweredStamp): string =>
  diffHash([...stamp.keys].sort().join("\0"));

/** One notice. It names no finding as told: nothing was judged. */
function unansweredNotice(request: DecideFirstRequest, stamp: UnansweredStamp): DecideStop {
  const { tags } = request.scope.settings;
  const ask = `Comment ${tagHint(tags.fix)} to make the change, or ${tagHint(tags.retry)} to try again.`;
  const notice = stopNotice(
    "fix-failed",
    request.at,
    {
      reason: DECISION_UNANSWERED,
      what: "The read-only look before a fix got no answer it could read.",
      why: unansweredDecisionWhy(openBlockingIds(request), request.unreadable),
    },
    [ask],
  );
  return {
    kind: "stop",
    outcome: stopWith(
      { ...notice, distinguish: unansweredMark(stamp) },
      "a read-only look got no answer it could read",
    ),
  };
}

/** Records the stop once. A later job at this head does not log it again. */
async function noteStop(
  deps: AgentStepDeps,
  request: DecideFirstRequest,
  why: string,
  stamp: UnansweredStamp,
): Promise<void> {
  const key = unansweredKey(request, stamp);
  const standing = await standingRow(deps.kit, request.scope, key);
  const stored = standing?.state === "confirmed";
  const logged = stored && standing?.detail?.["stopped"] === true;
  const detail = { why, stopped: true, keys: stamp.keys, epoch: stamp.epoch, spec: stamp.spec };
  if (stored) {
    if (!logged) await describeEffect(deps.kit, request.scope, key, detail);
  } else {
    await markDone(deps.kit, request.scope, key, detail);
  }
  if (logged) return;
  request.ctx.log.event("fix.decide.stopped", {
    head: request.headSha,
    reason: why === "timeout" ? "timeout" : "unreadable",
  });
}

async function stopUnanswered(
  deps: AgentStepDeps,
  request: DecideFirstRequest,
  why: string,
  stamp: UnansweredStamp,
): Promise<DecideStop> {
  await noteStop(deps, request, why, stamp);
  return unansweredNotice(request, stamp);
}

/**
 * The second question was already stored at this head. Ask nothing. When the
 * notice was posted, post nothing more.
 */
async function heldUnanswered(
  deps: AgentStepDeps,
  request: DecideFirstRequest,
  pending: readonly StoredFinding[],
  stamp: UnansweredStamp,
): Promise<DecideStop | null> {
  let standing: Awaited<ReturnType<typeof standingRow>> = null;
  let recorded: UnansweredStamp | null = null;
  for (const row of await deps.kit.effects.list(FIX_DECISION_UNANSWERED_EFFECT, {
    threadKey: request.threadKey,
  })) {
    const candidate = storedUnansweredStamp(row.detail);
    if (
      row.head !== request.headSha ||
      candidate === null ||
      candidate.epoch !== stamp.epoch ||
      candidate.spec !== stamp.spec ||
      !pending.every((finding) => candidate.keys.includes(leftOpenKey(request.headSha, finding)))
    )
      continue;
    const current = await standingRow(deps.kit, request.scope, {
      threadKey: request.threadKey,
      kind: FIX_DECISION_UNANSWERED_EFFECT,
      key: row.key,
      head: request.headSha,
    });
    if (current?.state !== "confirmed") continue;
    standing = current;
    recorded = candidate;
    break;
  }
  if (standing === null || recorded === null) return null;
  // Silent only when this very notice was posted. One at this head may have named another set.
  const posted = await standingRow(deps.kit, request.scope, {
    threadKey: request.threadKey,
    kind: NOTICE_EFFECT,
    key: noticeKey({
      kind: "fix-failed",
      reason: DECISION_UNANSWERED,
      head: request.headSha,
      distinguish: unansweredMark(recorded),
    }),
    head: request.headSha,
  });
  if (posted?.state === "confirmed") {
    return {
      kind: "stop",
      outcome: {
        kind: "done",
        reason: DECISION_UNANSWERED,
        summary: `stopped: ${DECISION_UNANSWERED}`,
        followUps: [],
      },
    };
  }
  await noteStop(deps, request, detailWhy(standing.detail), recorded);
  return unansweredNotice(request, recorded);
}

async function runOnce(
  scene: AskScene,
  turn: TurnInput,
  ticket: Ticket,
  prompt: string,
): Promise<Shot> {
  const { deps, request, asked } = scene;
  const { ctx, checkout } = asked;
  const result = await runTicket(deps, turn, ticket, {
    prompt,
    nonce: asked.nonce,
    cwd: checkout.cwd,
    scratchDir: checkout.scratchDir,
    workspaceId: checkout.workspaceId,
    headSha: request.headSha,
    watch: watchRuns(deps.kit, ctx),
    onActivity: () => ctx.activity(),
    onProcessLeft: () => {
      asked.processLeft.current = true;
    },
  });
  if (ctx.signal.aborted) throw abortError(ctx.signal);
  if (asked.processLeft.current || result.processLeft === true) {
    throw new TransientError("the agent could not run (launch)");
  }
  if (result.timedOut || timeLeft(scene) <= 0) return { kind: "timeout", result };
  if (result.idleKilled) throw new TransientError("the agent stopped producing output");
  if (!result.ok) {
    const event = exhaustionEventFor(ticket.runner.id, result.failure, ticket.runner.local);
    if (event !== null) {
      await deps.onExhaustion(event, {
        threadKey: request.threadKey,
        role: turn.role,
        runner: ticket.runner.id,
      });
      return "again";
    }
    throw new TransientError(`the agent could not run (${result.failure.class})`);
  }
  return { kind: "ran", result };
}

/** The first question. A model that is not on the list is not a failure of the call. */
async function askFirst(scene: AskScene, turn: TurnInput, prompt: string): Promise<FirstAsk> {
  const { deps, request } = scene;
  let exhausted = false;
  for (let tries = 0; tries <= deps.runners.ids().length; tries += 1) {
    const opened = await openTicket(deps, turn);
    if ("kind" in opened) return { kind: "refused", outcome: refusalStop(opened, request.at) };
    if (!modelAllowed(request, opened)) {
      await dropTicket(deps, opened);
      if (exhausted) throw new NoAgentNowError("the decision step has no named model left to ask");
      return { kind: "model" };
    }
    const shot = await runOnce(scene, turn, opened, prompt);
    if (shot === "again") {
      exhausted = true;
      continue;
    }
    return shot;
  }
  throw new NoAgentNowError("every runner for the role reported exhaustion");
}

/** The one repair, after its row is stored. A wait clears that row so the next job can ask again. */
async function settleRepair(
  scene: AskScene,
  turn: TurnInput,
  ticket: Ticket,
  prompt: string,
): Promise<RepairShot> {
  const { deps, request, asked } = scene;
  let current = ticket;
  for (let tries = 0; tries <= deps.runners.ids().length; tries += 1) {
    const shot = await runOnce(scene, turn, current, prompt);
    if (shot === "again") {
      const next = await openTicket(deps, turn);
      if ("kind" in next) {
        await forgetUnanswered(deps, request);
        return { kind: "refused", outcome: refusalStop(next, request.at) };
      }
      if (!modelAllowed(request, next)) {
        await dropTicket(deps, next);
        return { kind: "halted" };
      }
      current = next;
      continue;
    }
    take(scene, shot.result);
    if (shot.kind === "timeout") return { kind: "timeout" };
    const block = extractResultBlock(shot.result.finalMessage, { nonce: asked.nonce });
    if (!block.ok) return { kind: "unread", why: block.why };
    return { kind: "read", result: shot.result };
  }
  throw new NoAgentNowError("every runner for the role reported exhaustion");
}

async function askRepair(
  scene: AskScene,
  turn: TurnInput,
  failure: BlockFailure,
  previous: string,
  prior?: DecisionParse,
  repairIds?: readonly string[],
): Promise<DecideResult> {
  const { deps, request, asked } = scene;
  const targets = repairIds ?? asked.toAsk.map((finding) => finding.id);
  const repairAsked: Asked = { ...asked, repairIds: targets };
  const repairScene: AskScene = { ...scene, asked: repairAsked };
  const stamp = asked.unanswered;
  const limit = timeLeft(scene);
  if (limit <= 0) return stopUnanswered(deps, request, "timeout", stamp);
  const repairTurn: TurnInput = { ...turn, settings: decisionSettings(turn.settings, limit) };
  const prompt = repairPrompt(failure, asked.nonce, previous, targets);
  const opened = await openTicket(deps, repairTurn);
  if ("kind" in opened) return { kind: "stop", outcome: refusalStop(opened, request.at) };
  if (!modelAllowed(request, opened)) {
    await dropTicket(deps, opened);
    await forgetUnanswered(deps, request);
    throw new NoAgentNowError("the decision step has no named model left to ask");
  }
  // Before the call: a crash here leaves the row, and the next job does not ask again.
  try {
    await markDone(deps.kit, request.scope, unansweredKey(request, stamp), {
      why: failure.why,
      keys: stamp.keys,
      epoch: stamp.epoch,
      spec: stamp.spec,
    });
  } catch (error) {
    await dropTicket(deps, opened);
    throw error;
  }
  let shot: RepairShot;
  try {
    shot = await settleRepair(repairScene, repairTurn, opened, prompt);
  } catch (error) {
    if (canWait(error)) await forgetUnanswered(deps, request);
    throw error;
  }
  if (shot.kind === "refused") return { kind: "stop", outcome: shot.outcome };
  if (shot.kind === "halted") {
    await forgetUnanswered(deps, request);
    throw new NoAgentNowError("the decision step has no named model left to ask");
  }
  if (shot.kind === "read") {
    request.ctx.log.event("fix.decide.repair", { head: request.headSha, outcome: "read" });
    const judged = await judgeAsked(deps, request, repairAsked, shot.result, prior);
    if (judged.kind !== "stop" || judged.outcome.reason !== DECISION_UNANSWERED) {
      await forgetUnanswered(deps, request);
    }
    return judged;
  }
  const outcome = shot.kind === "timeout" ? "timeout" : "unreadable";
  request.ctx.log.event("fix.decide.repair", { head: request.headSha, outcome });
  const why = shot.kind === "timeout" ? "timeout" : shot.why;
  return stopUnanswered(deps, request, why, stamp);
}

async function runAsked(
  deps: AgentStepDeps,
  request: DecideFirstRequest,
  asked: Asked,
): Promise<DecideResult> {
  const { ctx, toAsk, baseline } = asked;
  const { headSha, fix } = request;
  const stamp = asked.unanswered;
  const rendered = renderDecisionPrompt({
    findings: toAsk.map((finding) => ({
      id: finding.id,
      severity: finding.severity,
      path: finding.file ?? "",
      line: finding.line ?? null,
      text: `${finding.title}\n${finding.body}`,
    })),
    changedFiles: request.files.map((file) => file.path),
    template: fix.decideFirst.template,
    maxDataChars: asked.turn.settings.maxDataChars,
    nonce: asked.nonce,
  });
  const scene: AskScene = {
    ...{ deps, request, asked },
    clock: { budget: fix.decideFirst.timeoutMs, startedAt: ctx.clock.now().getTime(), usedMs: 0 },
  };
  const first = await askFirst(scene, asked.turn, rendered.text);
  if (first.kind === "refused") return { kind: "stop", outcome: first.outcome };
  if (first.kind === "model") {
    skip(ctx.log, headSha, "model");
    return go(request.findings, headSha, baseline);
  }
  take(scene, first.result);
  if (first.kind === "timeout") return stopUnanswered(deps, request, "timeout", stamp);
  const block = extractResultBlock(first.result.finalMessage, { nonce: asked.nonce });
  if (!block.ok) {
    ctx.log.event("fix.decide.unreadable", { head: headSha, why: block.why });
    if (timeLeft(scene) <= 0) return stopUnanswered(deps, request, "timeout", stamp);
    return askRepair(scene, asked.turn, block, first.result.finalMessage);
  }
  const parsed = parseDecision(first.result.finalMessage, {
    nonce: asked.nonce,
    findingIds: asked.toAsk.map((finding) => finding.id),
  });
  const missing = parsed.findings.filter((item) => item.decision.kind === "none");
  if (missing.length > 0) {
    ctx.log.event("fix.decide.unreadable", { head: request.headSha, why: "finding-answer" });
    const failure: BlockFailure = {
      ok: false,
      why: "invalid",
      detail: "one or more requested findings had no readable answer",
    };
    return askRepair(
      scene,
      asked.turn,
      failure,
      "Readable answers for the other findings were received and must be kept.",
      parsed,
      missing.map((item) => item.id),
    );
  }
  return judgeAsked(deps, request, asked, first.result);
}

/**
 * Runs the decision when the setting is on and this head has blocking findings
 * the step has not answered. Returns a stop when the fixer has nothing left
 * that blocks, and otherwise the findings it should still see.
 */
export async function decideFirst(
  deps: AgentStepDeps,
  request: DecideFirstRequest,
): Promise<DecideResult> {
  const { ctx, findings, blockingIds, asksAgain, skipForRequest, headSha, fix } = request;
  if (!fix.decideFirst.enabled) return go(findings, headSha);
  const blocking = findings.filter(
    (finding) => blockingIds.includes(finding.id) && !isCheckFinding(finding.id),
  );
  const checks = findings.some(
    (finding) => blockingIds.includes(finding.id) && isCheckFinding(finding.id),
  );
  if (blocking.length === 0) {
    if (checks) skip(ctx.log, headSha, "checks");
    return go(findings, headSha);
  }
  if (asksAgain || skipForRequest) {
    skip(ctx.log, headSha, "asked");
    return go(findings, headSha);
  }

  const spec = diffHash(request.specLines.join("\n"));
  const latest = await latestDecisionEpoch(deps.kit, request.scope, request.threadKey);
  const stored = await load(deps, request.threadKey, headSha, spec, latest);
  const remembered = withheldHere(stored.here, headSha, request.open, spec, latest);
  const pending = blocking.filter(
    (finding) => !alreadyAnswered(stored.here, finding, headSha, spec, latest),
  );
  if (pending.length === 0) {
    skip(ctx.log, headSha, "answered");
    return finish(deps, request, remembered);
  }
  const stamp: UnansweredStamp = {
    keys: pending.map((finding) => leftOpenKey(headSha, finding)),
    epoch: latest,
    spec,
  };
  const held = await heldUnanswered(deps, request, pending, stamp);
  if (held !== null) return held;

  const checkout = await deps.checkouts.acquire({
    ...{ pull: request.pull, headSha, threadKey: request.threadKey, jobId: ctx.job.id },
    profile: "read-only",
    signal: ctx.signal,
    onActivity: () => ctx.activity(),
  });

  const processLeft = { current: false };
  try {
    const carried = await confirmCarry(request, checkout, pending, stored.held, spec);
    await storeCarried(deps, request, carried);
    const carriedIds = new Set(carried.map((fact) => fact.finding));
    const toAsk = pending.filter((finding) => !carriedIds.has(finding.id));
    const baseline = mergeFacts(carried, remembered);
    if (toAsk.length === 0) {
      skip(ctx.log, headSha, carried.length > 0 ? "carried" : "answered");
      return finish(deps, request, baseline);
    }
    const assigned = await fixTurn(
      deps,
      { ctx, scope: request.scope, threadKey: request.threadKey },
      fix,
      request.fixRuns,
      request.authorTrusted,
      request.raisedBy,
    );
    const turn: TurnInput = {
      ...assigned,
      profile: "read-only",
      settings: decisionSettings(assigned.settings, fix.decideFirst.timeoutMs),
      look: deps.readingLook(),
      ...waitNotices(deps.kit, ctx, request.scope, request.at),
    };
    return await runAsked(deps, request, {
      ...{ ctx, checkout, turn, toAsk, baseline, spec, processLeft, latest, unanswered: stamp },
      carried: carried.length,
      nonce: deps.newNonce(),
    });
  } finally {
    await checkout.release({ processLeft: processLeft.current });
  }
}

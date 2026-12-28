/**
 * The read-only decision before a fix (`fix.decide_first`). One call for every
 * blocking finding that is not a check, on the fixer's agent, in a read-only
 * checkout. A withhold is a no-change fact on the left-open row. The call is
 * not a fix round and not a fixer retry.
 *
 * A failure of this call (capacity, timeout, launch, an unreadable answer, a
 * refused ticket) ends the step for this job and hands every finding to the
 * fixer. An abort, a lost lease, withdrawn consent and a paused runner still
 * propagate. A person's request skips the step, and nothing stored withholds.
 */
import type { OutcomeWithFollowUps } from "../../core/followUps.js";
import { LeaseLostError, RunnersPausedError } from "../../core/types.js";
import type { HandlerContext, Logger } from "../../core/types.js";
import type { ChangedFile, PullRequest } from "../../forge/types.js";
import { exhaustionEventFor } from "../../runners/breakers.js";
import type { RunResult } from "../../runners/types.js";
import { judgeDecision, parseDecision } from "../protocol/decision.js";
import { sameFinding } from "../types.js";
import type { DecisionFile, FindingFingerprint } from "../types.js";
import { openTicket, runTicket } from "./agentTurn.js";
import type { TurnInput } from "./agentTurn.js";
import { TERMINAL_NOTICE_EFFECT } from "./common.js";
import type { Scope } from "./common.js";
import { renderDecisionPrompt } from "./decidePrompt.js";
import { describeEffect, markDone, standingRow } from "./effect.js";
import {
  leftOpenDetail,
  leftOpenKey,
  noChangeNoticeWhy,
  noChangeWhat,
  storedLeftOpen,
} from "./fixAfter.js";
import type { NoChangeFact, StoredDecided, StoredLeftOpen, StoredNoChange } from "./fixAfter.js";
import type { FixSettings } from "./fixPorts.js";
import { LEFT_OPEN_EFFECT } from "./fixWork.js";
import { fixTurn } from "./fixRound.js";
import type { NoticeContext } from "../notices.js";
import type { AgentStepDeps, Checkout, RoleSettings } from "./ports.js";
import { readConsentOrRetry, ConsentWithdrawnError } from "./post.js";
import type { StoredFinding } from "./reviewPrompt.js";
import { diffHash } from "./reviewedBase.js";
import { watchRuns } from "./runWatch.js";
import { stopNotice, stopWith, withoutConsent } from "./shared.js";
import { waitNotices } from "./pausedNotice.js";

/** What the fix handler needs the step to decide, and what it does with the answer. */
export interface DecideFirstRequest {
  readonly ctx: HandlerContext;
  readonly scope: Scope;
  readonly threadKey: string;
  readonly pull: PullRequest;
  readonly headSha: string;
  readonly fix: FixSettings;
  readonly findings: readonly StoredFinding[];
  readonly blockingIds: readonly string[];
  readonly files: readonly ChangedFile[];
  readonly specLines: readonly string[];
  readonly asksAgain: boolean;
  readonly at: NoticeContext;
  readonly commandTags: readonly string[];
  readonly actions: readonly string[];
  readonly fixRuns: Readonly<Record<string, number>>;
  readonly authorTrusted: boolean;
  readonly raisedBy: () => readonly string[];
}

/** The fixer runs, without the withheld and carried findings. */
export interface DecideGo {
  readonly kind: "go";
  readonly findings: readonly StoredFinding[];
  readonly withheld: readonly NoChangeFact[];
  readonly carried: readonly NoChangeFact[];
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

function go(
  findings: readonly StoredFinding[],
  withheld: readonly NoChangeFact[] = [],
  carried: readonly NoChangeFact[] = [],
): DecideGo {
  const drop = new Set([...withheld, ...carried].map((fact) => fact.finding));
  return {
    kind: "go",
    findings: drop.size === 0 ? findings : findings.filter((finding) => !drop.has(finding.id)),
    withheld,
    carried,
  };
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
      if (fact.print === undefined || fact.quoted === undefined || fact.quoted.length === 0) {
        continue;
      }
      held.push({
        fact: { ...fact, at: fact.at, spec: fact.spec, print: fact.print, quoted: fact.quoted },
      });
    }
  }
  return { here, held };
}

function answeredKeys(stored: StoredLeftOpen | null): Set<string> {
  return new Set([...(stored?.keys ?? []), ...(stored?.decided ?? []).map((item) => item.key)]);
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
  checkout: Checkout,
  pending: readonly StoredFinding[],
  held: readonly HeldFact[],
  headSha: string,
  spec: string,
): Promise<NoChangeFact[]> {
  const carried: NoChangeFact[] = [];
  for (const finding of pending) {
    for (const item of held) {
      if (item.fact.at === headSha || item.fact.spec !== spec) continue;
      if (!sameFinding(item.fact.print, finding.fingerprint)) continue;
      if (!(await bytesMatch(checkout, item, finding, headSha))) continue;
      // The later head may number the finding differently. The summary and the
      // fixer both use the id it has now.
      carried.push({ ...item.fact, finding: finding.id });
      break;
    }
  }
  return carried;
}

async function filesAt(
  checkout: Checkout,
  headSha: string,
  paths: readonly string[],
  changed: readonly ChangedFile[],
): Promise<DecisionFile[]> {
  const base = await checkout.mergeBase();
  const files: DecisionFile[] = [];
  for (const path of paths) {
    files.push({
      path,
      head: await checkout.textAt(headSha, path),
      base: base === "unknown" ? null : await checkout.textAt(base, path),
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

async function alreadyTold(deps: AgentStepDeps, request: DecideFirstRequest): Promise<DecideStop> {
  const { scope, threadKey, headSha } = request;
  await markDone(deps.kit, scope, {
    threadKey,
    kind: TERMINAL_NOTICE_EFFECT,
    key: headSha,
    head: headSha,
  });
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

function withheldStop(request: DecideFirstRequest, facts: readonly NoChangeFact[]): DecideStop {
  const notice = stopNotice(
    "gate-blocked",
    request.at,
    {
      reason: "fixer-no-change",
      what: noChangeWhat(facts),
      why: noChangeNoticeWhy(facts, [], request.commandTags),
    },
    request.actions,
  );
  return {
    kind: "stop",
    outcome: stopWith(notice, "a read-only look left a finding unchanged"),
  };
}

/** Withheld blocking findings stop the fixer. A check that remains is still its work. */
function finish(
  request: DecideFirstRequest,
  withheld: readonly NoChangeFact[],
  carried: readonly NoChangeFact[],
): DecideResult {
  const kept = go(request.findings, withheld, carried);
  const blockingLeft = kept.findings.some((finding) => request.blockingIds.includes(finding.id));
  if (!blockingLeft && withheld.length > 0) return withheldStop(request, withheld);
  return kept;
}

interface Asked {
  readonly ctx: HandlerContext;
  readonly checkout: Checkout;
  readonly turn: TurnInput;
  readonly toAsk: readonly StoredFinding[];
  readonly carried: readonly NoChangeFact[];
  readonly nonce: string;
  readonly spec: string;
  readonly processLeft: { current: boolean };
}

async function judgeAsked(
  deps: AgentStepDeps,
  request: DecideFirstRequest,
  asked: Asked,
  result: RunResult,
): Promise<DecideResult> {
  const { ctx, toAsk, carried, nonce, spec } = asked;
  const { headSha } = request;
  const parsed = parseDecision(result.finalMessage, {
    nonce,
    findingIds: toAsk.map((finding) => finding.id),
  });
  const unreadable = parsed.findings.every(
    (item) => item.decision.kind === "none" && item.decision.why === "unreadable",
  );
  if (unreadable) {
    skip(ctx.log, headSha, "unreadable");
    return go(request.findings, [], carried);
  }
  const paths = unique(
    parsed.findings.flatMap((item) =>
      item.decision.kind === "answer"
        ? item.decision.answer.evidence.map((passage) => passage.source.trim())
        : [],
    ),
  );
  let read: readonly DecisionFile[];
  try {
    read = await filesAt(asked.checkout, headSha, paths, request.files);
  } catch (error) {
    if (propagates(error)) throw error;
    skip(ctx.log, headSha, "unreadable");
    return go(request.findings, [], carried);
  }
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
      decided.push({ key, finding: item.id, ...(saidWrong ? { wrong: true } : {}) });
      continue;
    }
    const quoted = unique(judgement.passages.map((passage) => passage.source));
    const fact: StoredNoChange = {
      ...{ key, finding: item.id, ground: judgement.ground, source: first.source },
      ...{ reason: judgement.reason, quote: first.quote, changedHere: first.changedHere },
      ...{ byDecision: true, at: headSha, quoted, spec, print: finding.fingerprint },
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
    carried: carried.length,
  });
  const consent = await readConsentOrRetry(deps.kit, request.scope.pr);
  if (!consent.granted) return { kind: "stop", outcome: withoutConsent(consent) };
  const blockingLeft = finish(request, withheld, carried);
  if (blockingLeft.kind === "stop") return blockingLeft;
  const noneBlocking = blockingLeft.findings.every(
    (finding) => !request.blockingIds.includes(finding.id),
  );
  if (noneBlocking && carried.length > 0) return alreadyTold(deps, request);
  return blockingLeft;
}

async function runAsked(
  deps: AgentStepDeps,
  request: DecideFirstRequest,
  asked: Asked,
): Promise<DecideResult> {
  const { ctx, checkout, toAsk, carried } = asked;
  const { headSha, fix } = request;
  const opened = await openTicket(deps, asked.turn);
  if ("kind" in opened) {
    skip(ctx.log, headSha, opened.kind);
    return go(request.findings, [], carried);
  }
  const model = opened.model ?? "";
  if (!fix.decideFirst.models.includes(model)) {
    await deps.budget.release(opened.reservationId);
    await deps.runs.finish(opened.runId, { state: "exited", exitCode: null, failure: null });
    skip(ctx.log, headSha, "model");
    return go(request.findings, [], carried);
  }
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
  const result = await runTicket(deps, asked.turn, opened, {
    prompt: rendered.text,
    nonce: asked.nonce,
    cwd: checkout.cwd,
    scratchDir: checkout.scratchDir,
    workspaceId: checkout.workspaceId,
    headSha,
    watch: watchRuns(deps.kit, ctx),
    onActivity: () => ctx.activity(),
    onProcessLeft: () => {
      asked.processLeft.current = true;
    },
  });
  if (ctx.signal.aborted) throw abortError(ctx.signal);
  if (asked.processLeft.current || result.processLeft === true) {
    skip(ctx.log, headSha, "launch");
    return go(request.findings, [], carried);
  }
  if (result.timedOut || result.idleKilled) {
    skip(ctx.log, headSha, "timeout");
    return go(request.findings, [], carried);
  }
  if (!result.ok) {
    const event = exhaustionEventFor(opened.runner.id, result.failure, opened.runner.local);
    if (event !== null) {
      await deps.onExhaustion(event, {
        threadKey: request.threadKey,
        role: asked.turn.role,
        runner: opened.runner.id,
      });
      skip(ctx.log, headSha, result.failure.class);
      return go(request.findings, [], carried);
    }
    if (result.failure.class === "capacity" || result.failure.class === "launch") {
      skip(ctx.log, headSha, result.failure.class);
      return go(request.findings, [], carried);
    }
    skip(ctx.log, headSha, "unreadable");
    return go(request.findings, [], carried);
  }
  return judgeAsked(deps, request, asked, result);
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
  const { ctx, findings, blockingIds, asksAgain, headSha, fix } = request;
  if (!fix.decideFirst.enabled) return go(findings);
  const blocking = findings.filter(
    (finding) => blockingIds.includes(finding.id) && !isCheckFinding(finding.id),
  );
  const checks = findings.some(
    (finding) => blockingIds.includes(finding.id) && isCheckFinding(finding.id),
  );
  if (blocking.length === 0) {
    if (checks) skip(ctx.log, headSha, "checks");
    return go(findings);
  }
  if (asksAgain) {
    skip(ctx.log, headSha, "asked");
    return go(findings);
  }

  const spec = diffHash(request.specLines.join("\n"));
  const stored = await load(deps, request.threadKey, headSha);
  const answered = answeredKeys(stored.here);
  const pending = blocking.filter((finding) => !answered.has(leftOpenKey(headSha, finding)));
  if (pending.length === 0) {
    skip(ctx.log, headSha, "answered");
    return go(findings);
  }

  let checkout: Checkout;
  try {
    checkout = await deps.checkouts.acquire({
      ...{ pull: request.pull, headSha, threadKey: request.threadKey, jobId: ctx.job.id },
      profile: "read-only",
      signal: ctx.signal,
      onActivity: () => ctx.activity(),
    });
  } catch (error) {
    if (propagates(error)) throw error;
    skip(ctx.log, headSha, "checkout");
    return go(findings);
  }

  const processLeft = { current: false };
  try {
    const carried = await confirmCarry(checkout, pending, stored.held, headSha, spec);
    const carriedIds = new Set(carried.map((fact) => fact.finding));
    const toAsk = pending.filter((finding) => !carriedIds.has(finding.id));
    if (toAsk.length === 0) {
      skip(ctx.log, headSha, carried.length > 0 ? "carried" : "answered");
      if (carried.length === blocking.length) return await alreadyTold(deps, request);
      return go(findings, [], carried);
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
      ...{ ctx, checkout, turn, toAsk, carried, spec, processLeft },
      nonce: deps.newNonce(),
    });
  } finally {
    await checkout.release({ processLeft: processLeft.current });
  }
}

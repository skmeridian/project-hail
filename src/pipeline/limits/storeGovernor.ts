import { TransientError } from "../../core/types.js";
import type { Clock, EffectLedger, Logger, VerdictLog } from "../../core/types.js";
import type { WorkLog } from "../../core/workLog.js";
import type { ConflictFile, LoopQuestion, LoopVerdict } from "../handlers/deps.js";
import type { OptInStore, StagePolicy } from "../handlers/deps.js";
import { liveKeyOf, rowInMode } from "../handlers/effect.js";
import { FIX_CLAIMS_EFFECT, fixClaimsKeys } from "../handlers/fixClaims.js";
import { FIX_PUSH_EFFECT } from "../handlers/fixPush.js";
import type { StepLedger } from "../handlers/ports.js";
import type { GrantUseRecord, LimitGrantLog, StoredLimitGrant } from "../stores/limitGrants.js";
import { countFileTries, repeatedConflicts } from "./conflictTries.js";
import type { ConflictTries } from "./conflictTries.js";
import { readFixTotals } from "./fixGrowth.js";
import type { FixTotalsDeps } from "./fixGrowth.js";
import { forgivenRounds } from "./forgivenRounds.js";
import { decideLoop } from "./governor.js";
import { fixAnswers, reviewHistory, reviewedUpdates, roundCount } from "./loopFacts.js";
import type { FixAnswers } from "./loopFacts.js";
import type { RoundCount } from "./loopFacts.js";
import type { ExtendGrant, LimitId, LoopDecision, LoopLimitsConfig } from "./loopTypes.js";
import type { FixedHead, LoopState, LoopStep } from "./loopTypes.js";
import { CLEAN_UPDATE_STEP, ROUND_STEPS, UNANSWERED_STEP } from "./roundSteps.js";
import { NOT_MEASURED_YET } from "./sizeTypes.js";
import type { FixTotals, SizeReading } from "./sizeTypes.js";
import { toLoopVerdict } from "./verdict.js";

type ByHead = Readonly<Record<string, number>>;

/** The limits of the repository a thread belongs to. */
export interface ThreadLimits {
  readonly limits: LoopLimitsConfig;
  /** Severities that send a pull request to the fixer (`review.blocking_severities`). */
  readonly blockingSeverities: readonly string[];
  /** Which reviews the repository runs: they decide what must be left before a fix may start. */
  readonly stages: StagePolicy;
  /** Whether the repository names commands (`checks.commands`) that can test a claimed fix. */
  readonly checksConfigured: boolean;
}

/** The stores and readers behind the governor. Each is read afresh for every question. */
export interface StoreGovernorDeps {
  /** Throws when the thread's repository is not configured. */
  limitsFor(threadKey: string): ThreadLimits;
  readonly verdicts: Pick<VerdictLog, "history">;
  readonly steps: Pick<StepLedger, "byHead">;
  /**
   * Read for what the fixer pushed, claimed and changed. Written only to settle
   * whether a push that ended without an answer arrived.
   */
  readonly effects: Pick<EffectLedger, "get" | "confirm">;
  /**
   * Whether the thread's repository is in shadow mode now: the same reader the verdict log uses,
   * so the findings and the answers to them are always those of one mode.
   */
  isShadow(threadKey: string): boolean;
  /** See {@link FixTotalsDeps}. Absent on a worker without git. */
  readonly isOnCodeHost?: NonNullable<FixTotalsDeps["isOnCodeHost"]>;
  /** Every conflict resolution that was started, and which of them the host confirmed. */
  readonly conflicts: Pick<ConflictTries, "list">;
  readonly optIns: Pick<OptInStore, "get">;
  /** When the thread's jobs were running: the time `max_elapsed` counts. */
  readonly workLog: WorkLog;
  readonly grants: Pick<LimitGrantLog, "list" | "use">;
  /** The measured change at the head, or why there is none: see `sizeReader`. */
  measure(question: LoopQuestion, limits: LoopLimitsConfig): Promise<SizeReading>;
  readonly clock: Clock;
  readonly log: Pick<Logger, "event">;
}

/**
 * The limit a grant is recorded against. Before a fix, a grant that is needed
 * past any round limit of the whole pull request is one complete round. A
 * grant for the limit at one commit alone stays there.
 */
function grantedLimit(
  { limit, reached }: Extract<LoopDecision, { limit: LimitId }>,
  step: LoopStep,
): LimitId {
  if (limit === "update.max_attempts_per_file" && reached.includes("update.max_rounds_per_pr")) {
    return "update.max_rounds_per_pr"; // One command buys the attempt where both are reached.
  }
  if (step !== "fix" || !limit.includes(".max_rounds_per_")) return limit;
  return reached.some((id) => id.endsWith(".max_rounds_per_pr")) ? "fix.max_rounds_per_pr" : limit;
}

/**
 * The heads the fixer made out of a head at which a complete round was
 * bought, with the reviews they had. Nothing is read when none was bought.
 */
async function fixedHeads(
  effects: StoreGovernorDeps["effects"],
  { threadKey, headSha }: Pick<LoopQuestion, "threadKey" | "headSha">,
  grants: readonly StoredLimitGrant[],
  rounds: { readonly review: ByHead; readonly external: ByHead },
): Promise<FixedHead[]> {
  const bought = new Set(
    grants.flatMap(({ use, head }) => (use?.limit === "fix.max_rounds_per_pr" ? [head] : [])),
  );
  if (bought.size === 0) return [];
  const heads = new Set([headSha, ...Object.keys(rounds.review), ...Object.keys(rounds.external)]);
  const found: FixedHead[] = [];
  for (const head of heads) {
    const effect = { threadKey, kind: FIX_PUSH_EFFECT, key: head, head };
    const row = await effects.get(threadKey, FIX_PUSH_EFFECT, await liveKeyOf({ effects }, effect));
    const from = row?.detail?.["startHead"];
    if (typeof from !== "string" || !bought.has(from)) continue;
    const had = (byHead: ByHead): boolean => roundCount(byHead, head).atHead > 0;
    found.push({ head, from, review: had(rounds.review), external: had(rounds.external) });
  }
  return found;
}

/**
 * Per head the fixer ran at, what the host judged of its answers in every
 * round there, together.
 *
 * Invariant: a judgement of shadow mode counts only while the repository is
 * in shadow mode. There it counts like a live one, so a shadow loop stops
 * where the live one would.
 */
async function answersByHead(
  effects: StoreGovernorDeps["effects"],
  threadKey: string,
  rounds: ByHead,
  shadow: boolean,
): Promise<Record<string, FixAnswers>> {
  const byHead: Record<string, FixAnswers> = {};
  for (const [head, count] of Object.entries(rounds)) {
    const answers: FixAnswers[] = [];
    for (const key of fixClaimsKeys(head, count)) {
      const claims = { threadKey, kind: FIX_CLAIMS_EFFECT, key, head };
      const row = await rowInMode(effects, claims, shadow);
      answers.push(fixAnswers(row?.detail ?? null));
    }
    byHead[head] = {
      attempted: answers.flatMap(({ attempted }) => attempted),
      untested: answers.flatMap(({ untested }) => untested),
      unproven: answers.flatMap(({ unproven }) => unproven),
      unknown: answers.reduce((sum, { unknown }) => sum + unknown, 0),
    };
  }
  return byHead;
}

/**
 * The files a question about a conflict names; null where there are none to
 * count: another step, an update without a conflict, or a planning question.
 *
 * @throws when a job is about to start a model and does not say on which
 * files. Nothing could be counted then, so it is a mistake, not a pass.
 */
function conflictFilesOf(question: LoopQuestion): readonly ConflictFile[] | null {
  const { step, conflict, conflictFiles, planning } = question;
  if (step !== "update" || conflict === false) return null;
  if (conflictFiles !== undefined && conflictFiles.length > 0) return conflictFiles;
  if (planning === true) return null;
  throw new Error("a question about a conflict must name the conflicting files");
}

const withRound = (totals: FixTotals, lines: number): FixTotals => ({
  ...totals,
  changedLinesByFixes: totals.changedLinesByFixes + lines,
});

/** How far one grant raises a limit: one round, or for size and time as much again as is configured. */
function amountFor(decision: Extract<LoopDecision, { limit: LimitId }>, limits: LoopLimitsConfig) {
  if (decision.finding !== undefined) return decision.finding.max;
  if (decision.limit === "max_elapsed") return Math.ceil(limits.maxElapsedMs.max / 60_000);
  return 1;
}

function toExtendGrant(grant: StoredLimitGrant, use: GrantUseRecord, used: number, ttlMs: number) {
  return {
    id: grant.commentId,
    limit: use.limit as LimitId, // An unknown name matches no limit and so extends nothing.
    amount: use.amount,
    used,
    grantedAt: grant.grantedAt,
    expiresAt: new Date(grant.grantedAt.getTime() + ttlMs),
    headSha: grant.head,
    grantedBy: grant.grantedBy.id,
    ...(used === 0 ? {} : { usedAtHistory: use.historyLength }),
  } satisfies ExtendGrant;
}

/**
 * Decides with the grants. A stored grant names no limit: it is given to the
 * limit that stops the loop, one grant at a time, oldest first, and only at
 * the head it was given at. Returns the uses a `continue` depends on. Pure.
 */
export function decideWithGrants(
  state: Omit<LoopState, "grants">,
  limits: LoopLimitsConfig,
  stored: readonly StoredLimitGrant[],
): { readonly decision: LoopDecision; readonly uses: ReadonlyMap<string, GrantUseRecord> } {
  const ttl = limits.parkTimeoutMs;
  const grants: ExtendGrant[] = stored.flatMap((grant) =>
    grant.use === null ? [] : [toExtendGrant(grant, grant.use, grant.use.amount, ttl)],
  );
  const planned = new Map<string, GrantUseRecord>();
  let decision = decideLoop({ ...state, grants }, limits);
  for (const grant of stored) {
    if (decision.kind === "continue" || decision.kind === "unmeasured") break;
    const expired = !(state.now.getTime() < grant.grantedAt.getTime() + ttl);
    if (grant.use !== null || grant.head !== state.headSha || expired) continue;
    const amount = amountFor(decision, limits);
    const limit = grantedLimit(decision, state.step);
    const use = { limit, amount, historyLength: state.history.length };
    planned.set(grant.commentId, use);
    grants.push(toExtendGrant(grant, use, 0, ttl));
    decision = decideLoop({ ...state, grants }, limits);
  }
  const uses = new Map<string, GrantUseRecord>();
  if (decision.kind === "continue") {
    for (const { grantId } of decision.consume) {
      const use = planned.get(grantId);
      if (use !== undefined) uses.set(grantId, use);
    }
  }
  return { decision, uses };
}

/**
 * The loop governor over the stores: builds the whole {@link LoopState} for
 * a question, decides, records the grants a `continue` used, and answers.
 *
 * Invariants:
 * - This is the one place rounds are counted for a limit; the README of this
 *   directory names the rows it reads. A handler passes no count.
 * - Fail closed: a read that fails throws, so the job is retried and no
 *   round runs on facts nobody could read. The same holds for a thread with
 *   no recorded opt-in, which has no start time.
 * - A change that could not be measured throws too: retried, then one
 *   failure notice. It never passes in silence.
 * - A grant is recorded as spent before the answer is `continue`. If another
 *   job spent it first the question fails and is asked again. Only a question
 *   that starts nothing (`onlyAsking`) spends none.
 * - Asking twice about one round is harmless: a spent grant stays in force
 *   for what it bought.
 */
export function storeGovernor(
  deps: StoreGovernorDeps,
): (question: LoopQuestion) => Promise<LoopVerdict> {
  return async (question) => {
    const { threadKey, headSha, step } = question;
    const spentAt = question.unpushedSha ?? headSha;
    const files = conflictFilesOf(question);
    const { limits, blockingSeverities, stages, checksConfigured } = deps.limitsFor(threadKey);
    const [log, reviews, fixes, externals, tries, clean, unanswered, optIn, work, grants, size] =
      await Promise.all([
        deps.verdicts.history(threadKey),
        deps.steps.byHead(threadKey, ROUND_STEPS.review),
        deps.steps.byHead(threadKey, ROUND_STEPS.fix),
        deps.steps.byHead(threadKey, ROUND_STEPS.external),
        step === "update" ? deps.conflicts.list(threadKey) : [],
        deps.steps.byHead(threadKey, CLEAN_UPDATE_STEP),
        deps.steps.byHead(threadKey, UNANSWERED_STEP),
        deps.optIns.get(threadKey),
        deps.workLog.spans(threadKey),
        deps.grants.list(threadKey),
        deps.measure(question, limits),
      ]);
    if (optIn === null) throw new TransientError("no opt-in is recorded for the thread");
    const rounds: Readonly<Record<LoopStep, RoundCount>> = {
      review: roundCount(reviews, spentAt),
      fix: roundCount(fixes, spentAt),
      external: roundCount(externals, spentAt),
      // An update makes a new head, so there is no count at one commit.
      update: {
        atHead: 0,
        forPr: tries.length + reviewedUpdates(clean, [reviews, externals]),
      },
    };
    const shadow = deps.isShadow(threadKey);
    const forgiven =
      step === "fix"
        ? await forgivenRounds(deps.effects, {
            ...{ threadKey, head: spentAt, rounds: rounds.fix.atHead, shadow },
          })
        : 0;
    if (forgiven > 0) {
      deps.log.event("limit.rounds-forgiven", { threadKey, head: spentAt, count: forgiven });
    }
    const answers = await answersByHead(deps.effects, threadKey, fixes, shadow);
    const unknown = Object.values(answers).reduce((sum, answer) => sum + answer.unknown, 0);
    if (unknown > 0) {
      deps.log.event("limit.unknown-judgement", { threadKey, head: headSha, count: unknown });
    }
    const fixed = await fixedHeads(deps.effects, { threadKey, headSha: spentAt }, grants, {
      review: reviews,
      external: externals,
    });
    const { push } = question;
    const measured = "unmeasured" in size ? null : size;
    const totals =
      step !== "fix" || (measured === null && push === undefined)
        ? null
        : await readFixTotals(deps, {
            ...{ threadKey, headSha, rounds: fixes, shadow },
            when: push !== undefined ? "push" : question.planning === true ? "plan" : "start",
            seen: new Set([headSha, spentAt, ...[reviews, fixes, externals].flatMap(Object.keys)]),
            sizeNow: measured?.pr.changedLines ?? null,
          });
    const now = deps.clock.now();
    const counts =
      files === null ? null : countFileTries(tries, { files, headSha, baseSha: question.baseSha });
    const extensions = tries.flatMap(({ extension, returned }) =>
      extension === null || returned ? [] : [extension],
    );
    const state = {
      step,
      headSha,
      roundsAtHead: rounds[step].atHead - forgiven,
      roundsForPr: rounds[step].forPr,
      checks: {
        review: stages.internal === "off" ? null : rounds.review.forPr,
        external: stages.external === "required" ? rounds.external.forPr : null,
      },
      unanswered: roundCount(unanswered, spentAt),
      conflict: counts === null ? null : { files: counts, extensions },
      fixedHeads: fixed,
      history: reviewHistory(log, answers, blockingSeverities, checksConfigured),
      size: measured === null || totals === null ? size : { ...measured, fixes: totals },
      ...(push === undefined || totals === null
        ? {}
        : { push: { ...push, fixes: withRound(totals, push.changedLines) } }),
      work,
      loopStartedAt: new Date(optIn.since),
      now,
    };
    const { decision, uses } = decideWithGrants(state, limits, grants);
    for (const [commentId, use] of question.onlyAsking === true ? [] : uses) {
      if (!(await deps.grants.use(threadKey, commentId, use))) {
        throw new TransientError("a limit extension was spent by another job");
      }
      deps.log.event("limit.extended", { threadKey, limit: use.limit, amount: use.amount });
    }
    for (const { key } of decision.warnings) {
      deps.log.event("limit.warned", { threadKey, head: headSha, limit: key });
    }
    if (decision.kind === "unmeasured") {
      throw new TransientError(`the size of the change is unknown (${decision.reason})`);
    }
    if (decision.kind !== "continue" && question.onlyAsking !== true) {
      const { limit, reached } = decision;
      deps.log.event("limit.reached", { threadKey, step, action: decision.kind, limit, reached });
    }
    const verdict = toLoopVerdict(decision, now, limits.parkTimeoutMs);
    if (verdict.action !== "continue") return verdict;
    const extension = decision.kind === "continue" ? (decision.extension ?? null) : null;
    const again = repeatedConflicts(counts ?? []);
    return {
      ...verdict,
      ...(size === NOT_MEASURED_YET ? { unmeasured: true as const } : {}),
      ...(push === undefined ? {} : { sizeBefore: totals?.changedLinesBefore ?? null }),
      ...(counts === null ? {} : { conflictTry: { ordinal: tries.length + 1, extension } }),
      ...(again.length === 0 ? {} : { repeated: again }),
    };
  };
}

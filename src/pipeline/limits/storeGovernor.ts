import { TransientError } from "../../core/types.js";
import type { Clock, Logger, VerdictLog } from "../../core/types.js";
import type { LimitGrant, LoopQuestion, LoopVerdict, OptInStore } from "../handlers/deps.js";
import type { StepLedger } from "../handlers/ports.js";
import type { FindingFingerprint } from "../types.js";
import { decideLoop } from "./governor.js";
import {
  externalRounds,
  FIX_ROUND_STEP,
  fixRoundCount,
  reviewHistory,
  reviewRounds,
} from "./loopFacts.js";
import type { RoundCount } from "./loopFacts.js";
import type { ExtendGrant, LimitId, LoopDecision, LoopLimitsConfig } from "./loopTypes.js";
import type { LoopState, LoopStep } from "./loopTypes.js";
import type { SizeReading } from "./sizeTypes.js";
import { toLoopVerdict } from "./verdict.js";

/** What a grant was spent on. */
export interface GrantUseRecord {
  readonly limit: string;
  /** In the unit of the limit; see `ExtendGrant.amount`. */
  readonly amount: number;
  /** Recorded reviews of the thread when it was spent. */
  readonly historyLength: number;
}

/** A stored grant. `use` is null until the governor spends it. */
export interface StoredGrant extends LimitGrant {
  readonly grantedAt: Date;
  readonly use: GrantUseRecord | null;
}

/** The limit grants as the governor needs them. */
export interface LimitGrantLog {
  /** Every grant of the thread, oldest first. */
  list(threadKey: string): Promise<readonly StoredGrant[]>;
  /** Records what a grant was spent on, only while it is unspent. @returns false when it was already spent or is unknown. */
  use(threadKey: string, commentId: string, record: GrantUseRecord): Promise<boolean>;
}

/** The limits of the repository a thread belongs to. */
export interface ThreadLimits {
  readonly limits: LoopLimitsConfig;
  /** Severities that send a pull request to the fixer (`review.blocking_severities`). */
  readonly blockingSeverities: readonly string[];
}

/** The stores and readers behind the governor. Each is read afresh for every question. */
export interface StoreGovernorDeps {
  /** Throws when the thread's repository is not configured. */
  limitsFor(threadKey: string): ThreadLimits;
  readonly verdicts: Pick<VerdictLog, "history">;
  readonly steps: Pick<StepLedger, "byHead">;
  readonly optIns: Pick<OptInStore, "get">;
  readonly grants: LimitGrantLog;
  /** Per head, the findings the fixer claimed to have fixed in answer to the review of that head. */
  fixClaims(threadKey: string): Promise<Readonly<Record<string, readonly FindingFingerprint[]>>>;
  /** The measured change at the head, or why there is none: see `measurePullRequest`. */
  measure(question: LoopQuestion, limits: LoopLimitsConfig): Promise<SizeReading>;
  readonly clock: Clock;
  readonly log: Pick<Logger, "event">;
}

/** How far one grant raises a limit: one round, or for size and time as much again as is configured. */
function amountFor(decision: Extract<LoopDecision, { limit: LimitId }>, limits: LoopLimitsConfig) {
  if (decision.finding !== undefined) return decision.finding.max;
  if (decision.limit === "max_elapsed") return Math.ceil(limits.maxElapsedMs.max / 60_000);
  return 1;
}

function toExtendGrant(grant: StoredGrant, use: GrantUseRecord, used: number, ttlMs: number) {
  return {
    id: grant.commentId,
    limit: use.limit as LimitId, // An unknown name matches no limit and so extends nothing.
    amount: use.amount,
    used,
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
  stored: readonly StoredGrant[],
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
    const use = { limit: decision.limit, amount, historyLength: state.history.length };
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
 *   job spent it first the question fails and is asked again.
 * - Asking twice about one round is harmless: a spent grant stays in force
 *   for what it bought.
 */
export function storeGovernor(
  deps: StoreGovernorDeps,
): (question: LoopQuestion) => Promise<LoopVerdict> {
  return async (question) => {
    const { threadKey, headSha, step } = question;
    const { limits, blockingSeverities } = deps.limitsFor(threadKey);
    const [log, fixes, optIn, grants, claims, size] = await Promise.all([
      deps.verdicts.history(threadKey),
      deps.steps.byHead(threadKey, FIX_ROUND_STEP),
      deps.optIns.get(threadKey),
      deps.grants.list(threadKey),
      deps.fixClaims(threadKey),
      deps.measure(question, limits),
    ]);
    if (optIn === null) throw new TransientError("no opt-in is recorded for the thread");
    const rounds: Readonly<Record<LoopStep, RoundCount>> = {
      review: reviewRounds(log, headSha),
      fix: fixRoundCount(fixes, headSha),
      external: externalRounds(log, headSha),
    };
    const now = deps.clock.now();
    const state = {
      step,
      headSha,
      roundsAtHead: rounds[step].atHead,
      roundsForPr: rounds[step].forPr,
      history: reviewHistory(log, claims, blockingSeverities),
      size,
      loopStartedAt: new Date(optIn.at),
      now,
    };
    const { decision, uses } = decideWithGrants(state, limits, grants);
    for (const [commentId, use] of uses) {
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
    if (decision.kind !== "continue") {
      const { limit, reached } = decision;
      deps.log.event("limit.reached", { threadKey, step, action: decision.kind, limit, reached });
    }
    return toLoopVerdict(decision, now, limits.parkTimeoutMs);
  };
}

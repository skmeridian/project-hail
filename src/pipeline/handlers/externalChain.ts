import type { EffectLedger, EffectProbe, HandlerContext } from "../../core/types.js";
import { currentChecks } from "../../forge/types.js";
import type { CodeHost, Comment, PrRef, PullRequest, Target } from "../../forge/types.js";
import { isShadowId, writeModeOf } from "../../forge/writeGuard.js";
import { evaluateChain, isLate, noVerdictReason } from "../../reviewers/chain.js";
import type { MemberState } from "../../reviewers/chain.js";
import { canSummonAgain, decideSummon } from "../../reviewers/summonBudget.js";
import { createSummonContext } from "../../reviewers/summonContext.js";
import type { ChainVerdict, ExternalReviewer, PrActivity } from "../../reviewers/types.js";
import type { ReviewerPolicy, SummonReceipt, SummonRecord } from "../../reviewers/types.js";
import { DEFAULT_MAX_COMMENT_CHARS, guardOutbound } from "../outboundGuard.js";

import { comparedBase } from "./baseFacts.js";
import { answersSince } from "./baseSeen.js";
import type { BaseChange } from "./baseSeen.js";
import { ownershipLost } from "./common.js";
import type { Scope } from "./common.js";
import { requireConsent, stopIfOff } from "./post.js";
import {
  describeEffect,
  effect,
  isDone,
  isShadowRow,
  markDone,
  shadowText,
  standingRow,
} from "./effect.js";
import { HEAD_SEEN_EFFECT } from "./stageKit.js";
import { agentWaitEnd } from "./externalAgentWait.js";
import type { ExternalReviewSetup, StageDeps } from "./stageKit.js";

/** Effect kind of one summon: key `<reviewer>:<head>:<attempt>`, detail `{ at }`. */
export const SUMMON_EFFECT = "external-summon";
/** Effect kind of the comment that is a marker-free summon: same key, detail `{ commentId }`. */
export const SUMMON_COMMENT_EFFECT = "external-summon-comment";
/** Effect kind noting that a read-back did not find that comment: same key, detail `{ at }` (null: forgotten). */
export const SUMMON_ABSENT_EFFECT = "external-summon-absent";

/** Effect kind of one more round of asking, granted by a trusted `retry`: key `<head>:<n>`, bound to the head. */
export const EXTERNAL_RETRY_EFFECT = "external-retry";

/** How many extra rounds of asking a trusted person granted at `head`. */
export async function retriesGranted(
  effects: EffectLedger,
  threadKey: string,
  head: string,
): Promise<number> {
  let n = 0;
  while (await effects.has(threadKey, EXTERNAL_RETRY_EFFECT, `${head}:${String(n + 1)}`)) n += 1;
  return n;
}

/**
 * What a trusted `retry` means for the external review of `head`: every
 * reviewer may be asked `maxSummonsPerHead` times more, and the overall wait
 * starts afresh.
 *
 * Invariant: earlier summons stay on record. Attempts keep counting up, so a
 * new request has a marker of its own and an old one is never taken for it.
 */
export async function retryExternal(
  deps: Pick<StageDeps, "effects">,
  threadKey: string,
  head: string,
): Promise<void> {
  const next = `${head}:${String((await retriesGranted(deps.effects, threadKey, head)) + 1)}`;
  await deps.effects.reserve(threadKey, EXTERNAL_RETRY_EFFECT, next, head);
  await deps.effects.confirm(threadKey, EXTERNAL_RETRY_EFFECT, next);
  await deps.effects.clearHead(threadKey, HEAD_SEEN_EFFECT, head);
}

/** The reviewer's policy with the requests a trusted person granted at this head added. Pure. */
export function grantedPolicy(reviewer: ExternalReviewer, retries: number): ReviewerPolicy {
  const { policy } = reviewer;
  return { ...policy, maxSummonsPerHead: policy.maxSummonsPerHead * (1 + retries) };
}

const summonKey = (reviewerId: string, head: string, attempt: number): string =>
  `${reviewerId}:${head}:${String(attempt)}`;

/** The configured name of the reviewer in the key of a {@link SUMMON_EFFECT} row, or null. */
export function reviewerOfSummon(key: string, head: string | null): string | null {
  const end = head === null ? -1 : key.lastIndexOf(`:${head}:`);
  return end < 1 ? null : key.slice(0, end);
}

/**
 * Reviews with the text and its edit state as the code host has them now.
 * Both come from one read, so the state is about exactly the text beside it.
 * Where the code host cannot say, the state is left out and the text approves nothing.
 */
async function reviewsWithTexts(host: CodeHost, pr: PrRef): Promise<PrActivity["reviews"]> {
  const reviews = await host.reviews.list(pr);
  if (host.reviews.texts === undefined || reviews.every(({ body }) => body.trim() === "")) {
    return reviews;
  }
  const texts = new Map((await host.reviews.texts(pr)).map((text) => [text.reviewId, text]));
  return reviews.map((review) => {
    const text = texts.get(review.id);
    if (text === undefined) return review;
    const { edited, lastEditor, minimized, body } = text;
    return {
      ...review,
      body,
      ...(edited === undefined ? {} : { edited }),
      ...(lastEditor === undefined ? {} : { lastEditor }),
      ...(minimized === undefined ? {} : { minimized }),
    };
  });
}

/**
 * Everything the reviewers judge, read from the code host now.
 *
 * Invariant: the activity names the head it was read for, and only checks
 * reported for that head are in it, so no reviewer can judge another commit.
 * `listed` is the read of its comments when the caller has just made it.
 */
export async function readActivity(
  deps: Pick<StageDeps, "agentReviews" | "externalReview">,
  host: CodeHost,
  pr: PullRequest,
  threadKey: string,
  listed?: Promise<Comment[]>,
): Promise<PrActivity> {
  const head = pr.headSha;
  const listedBases = deps.externalReview(pr.ref.repo)?.baseBranches ?? [];
  const [comments, reviews, threads, checks, agentReviews] = await Promise.all([
    listed ?? host.comments.list({ kind: "pr", ...pr.ref }),
    reviewsWithTexts(host, pr.ref),
    host.threads.list(pr.ref),
    host.checks.atCommit(pr.ref.repo, head, comparedBase(pr.baseBranch, listedBases)),
    deps.agentReviews?.(threadKey, head),
  ]);
  return {
    head,
    comments,
    reviews,
    threads,
    checks: currentChecks(checks, head),
    requestedReviewers: pr.requestedReviewers,
    ...(agentReviews === undefined ? {} : { agentReviews }),
  };
}

/** A summon that was begun and not confirmed. `sent` false: the request never left (still `reserved`). */
interface Unsettled {
  readonly attempt: number;
  readonly since: Date;
  readonly sent: boolean;
}

/** One chain member's stored summons for a head and what the ledger says about the next one. */
interface Summons {
  /** Confirmed summons, oldest first. */
  readonly receipts: SummonReceipt[];
  /** A summon that was started and never confirmed: its outcome is unknown. */
  readonly unsettled: Unsettled | null;
  /** True when a request left Hail, or may have: one row at least is not flagged as shadow. */
  readonly sent: boolean;
}

async function readSummons(
  deps: StageDeps,
  target: Scope,
  threadKey: string,
  reviewerId: string,
  policy: ReviewerPolicy,
  head: string,
): Promise<Summons> {
  const receipts: SummonReceipt[] = [];
  let unsettled: Summons["unsettled"] = null;
  let sent = false;
  for (let attempt = 1; attempt <= policy.maxSummonsPerHead; attempt += 1) {
    const key = summonKey(reviewerId, head, attempt);
    const row = await standingRow(deps, target, { threadKey, kind: SUMMON_EFFECT, key });
    if (row === null) break;
    if (!isShadowRow(row)) sent = true;
    if (row.state === "confirmed") {
      const at = row.detail?.["at"];
      receipts.push({
        head,
        attempt,
        at: typeof at === "string" ? at : row.updatedAt.toISOString(),
      });
    } else {
      unsettled = { attempt, since: row.updatedAt, sent: row.state === "attempted" };
      break;
    }
  }
  return { receipts, unsettled, sent };
}

/**
 * The durable record of one marker-free summon. It lives on the effect
 * ledger (`external-summon-comment`, `external-summon-absent`) and has no
 * table of its own, so it is as durable as every other effect.
 * In shadow mode nothing is stored: a comment that was never sent has no id.
 */
export function summonRecord(
  effects: EffectLedger,
  threadKey: string,
  /** The summon key, and the head both rows are bound to. */
  { key, head }: { readonly key: string; readonly head: string },
  taken: () => Promise<readonly string[]>,
  live: boolean,
): SummonRecord {
  const absentSince = async (): Promise<string | null> => {
    const at = (await effects.get(threadKey, SUMMON_ABSENT_EFFECT, key))?.detail?.["at"];
    return typeof at === "string" ? at : null;
  };
  return {
    async read() {
      const row = await effects.get(threadKey, SUMMON_COMMENT_EFFECT, key);
      if (row === null) return null;
      const id = row.detail?.["commentId"];
      if (row.state === "confirmed" && typeof id === "string")
        return { state: "posted", commentId: id };
      const absent = await absentSince();
      return {
        state: "attempted",
        since: row.updatedAt.toISOString(),
        taken: await taken(),
        ...(absent === null ? {} : { absentSince: absent }),
      };
    },
    async begin() {
      if (live) await effects.reserve(threadKey, SUMMON_COMMENT_EFFECT, key, head);
    },
    async noteAbsent(at) {
      if (!live) return;
      // The earliest failed read-back is kept; null forgets it before a new post.
      if (at !== null && (await absentSince()) !== null) return;
      await effects.reserve(threadKey, SUMMON_ABSENT_EFFECT, key, head);
      await effects.confirm(threadKey, SUMMON_ABSENT_EFFECT, key, {
        at: at === null ? null : at.toISOString(),
      });
    },
    async confirm(commentId) {
      // A stand-in id from shadow mode is not the id of anything and is never stored.
      if (!live || isShadowId(commentId)) return;
      await effects.confirm(threadKey, SUMMON_COMMENT_EFFECT, key, { commentId });
    },
  };
}

/** Whether a verdict is the reviewer's judgment of the commit, and no refusal, sign of life or silence. */
const isAnswer = (verdict: MemberState["verdict"]): boolean =>
  verdict.kind === "approved" || verdict.kind === "changes";

/** What {@link readChain} needs to know about the job it runs in. */
export interface ChainRun {
  readonly deps: StageDeps;
  readonly target: Scope;
  readonly setup: ExternalReviewSetup;
  readonly threadKey: string;
  readonly activity: PrActivity;
  /** When the head was first seen: silence of a reviewer that is never summoned starts here. */
  readonly headSince: Date;
  /** The change of the base branch that an answer must be newer than, or null. */
  readonly baseChange: BaseChange | null;
  /**
   * The job that may summon. Absent: read only (the gate), and nobody is asked.
   */
  readonly ctx?: HandlerContext;
}

/** The chain's answer for the head, and what was done to get it. */
export interface ChainReading {
  readonly verdict: ChainVerdict;
  /** No verdict can be expected in the usual time any more (`isLate`). */
  readonly late: boolean;
  readonly members: readonly MemberState[];
  /** Reviewer ids asked in this run. */
  readonly summoned: readonly string[];
  /** Reviewer ids that are due to be asked and were not, because the run was read only. */
  readonly due: readonly string[];
  /** Keys of the summons that ended without a verdict: refused, or silent past the limit. */
  readonly unanswered: readonly string[];
  /** Reviews asked of a local agent that have no recorded result: a job has to run each of them. */
  readonly toRun: readonly { readonly reviewerId: string; readonly attempt: number }[];
  /** Reviewer ids that shadow mode kept from being asked and that have no answer at the head. */
  readonly unasked: readonly string[];
  /** Reviewer ids with an answer at the head although Hail, in shadow mode, never asked them. */
  readonly unrequested: readonly string[];
  /** Reviewers whose newest answer is no verdict, each with the host's reason: `<id>: <reason>`. */
  readonly uncounted: readonly string[];
  /** When the next reviewer falls silent, or null when none is being timed. */
  readonly nextSilenceAt: Date | null;
  /** The latest end of a pause that holds, or held, a local agent's outstanding review up; null when there is none. */
  readonly pausedUntil: Date | null;
}

/**
 * Reads every chain member's verdict for the current head and, when given a
 * lease, asks the members that are due.
 *
 * Invariants:
 * - A verdict counts only for the head the activity was read for.
 * - After a change of the base branch only newer answers count, and a
 *   reviewer that was asked before it is asked again.
 * - A summon goes through `effect()`: ownership re-asked, keyed in the
 *   ledger, fenced by the lease. One whose outcome was never learned is run
 *   again only because the reviewer reads its own summon back before
 *   posting, so it is settled by a read and never sent twice.
 * - A reviewer is asked at most `maxSummonsPerHead` times per head, and as
 *   many times again for each trusted `retry` ({@link retryExternal}).
 * - A local agent is not late while a pause that ends by itself holds it up:
 *   its silence counts from the end of that pause, so no request is used up.
 * - In shadow mode the reviewer's writes are held back by the guard and the
 *   summon is recorded flagged. Nobody was asked, so nothing is late, refused
 *   or unanswered because of it: the summon is not repeated and spends
 *   nothing. The reviewer may still answer somebody else: findings or an
 *   approval at the head count whenever they were written. A flagged summon
 *   is no receipt once the repository is live: the reviewer is then asked for real.
 */
export async function readChain(run: ChainRun): Promise<ChainReading> {
  // `activity.headPushedAt` stays unset, so no approval is bound by time alone: no code host
  // adapter reports when the pull request last came to this head, and `headSince` is the first
  // time only. After a push and a force-push back it would admit an approval of the other commit.
  const { deps, target, setup, threadKey, baseChange, ctx } = run;
  const activity = answersSince(run.activity, baseChange);
  const head = activity.head;
  const now = deps.clock.now();
  /** The members as `isLate` sees them: one that had to be asked again, or is paused, is not in time. */
  const seenInTime: MemberState[] = [];
  const members: MemberState[] = [];
  const summoned: string[] = [];
  const due: string[] = [];
  const unanswered: string[] = [];
  const toRun: { reviewerId: string; attempt: number }[] = [];
  const unasked: string[] = [];
  const unrequested: string[] = [];
  const uncounted: string[] = [];
  const shadow = writeModeOf(target.host, target.repo) === "shadow";
  let nextSilenceAt: Date | null = null;
  const pauses: number[] = [];
  const retries = await retriesGranted(deps.effects, threadKey, head);

  for (const id of setup.chain.reviewers) {
    const reviewer = setup.reviewers.get(id);
    if (reviewer === undefined) continue; // evaluateChain reports the missing member as stalled.
    const policy = grantedPolicy(reviewer, retries);
    const summons = await readSummons(deps, target, threadKey, reviewer.id, policy, head);
    let receipts = summons.receipts;
    const runHere = setup.agents?.has(id) === true;
    // Shadow mode sent this reviewer nothing, and it does not review by itself. A local agent is
    // no such reviewer: Hail runs it in shadow mode too, and holds back only the comment.
    const heldBack = shadow && !summons.sent && !policy.autoReviewsOnPush && !runHere;
    // A reviewer that reviews every push by itself is timed from the first sighting of the head.
    const implicit: SummonReceipt = { head, attempt: 0, at: run.headSince.toISOString() };
    const newest = (): SummonReceipt | null =>
      receipts.at(-1) ?? (reviewer.policy.autoReviewsOnPush ? implicit : null);
    // Asked about another base: nobody waits for that answer. The request counts as one without a
    // verdict, so changing the base back and forth buys no requests beyond the limit.
    const outdated = (): boolean => {
      const last = receipts.at(-1);
      return last !== undefined && baseChange !== null && last.at < baseChange.noted;
    };
    const asking = receipts.at(-1);
    const pauseEnd =
      runHere && asking !== undefined
        ? await agentWaitEnd(deps, target, {
            ...{ threadKey, head, reviewerId: id, attempt: asking.attempt },
          })
        : null;
    /** The receipt silence is counted from. */
    const timed = (receipt: SummonReceipt): SummonReceipt =>
      pauseEnd !== null &&
      receipt.attempt === asking?.attempt &&
      pauseEnd.getTime() > Date.parse(receipt.at)
        ? { ...receipt, at: pauseEnd.toISOString() }
        : receipt;
    const judge = (): Pick<MemberState, "verdict" | "silent"> & { reason: string | null } => {
      if (heldBack) {
        const said = reviewer.verdictAt(activity, head, null);
        // Somebody else's answer is not held against the reviewer, but people are told why it did not count.
        const reason = noVerdictReason(said);
        return { verdict: isAnswer(said) ? said : { kind: "none" }, silent: false, reason };
      }
      const since = newest();
      const verdict = reviewer.verdictAt(activity, head, since);
      const silent =
        since !== null &&
        (outdated() ||
          (verdict.kind === "none" && pauseEnd !== null
            ? reviewer.isSilent(activity, timed(since), now)
            : reviewer.isSilent(activity, since, now)));
      return { verdict, silent, reason: noVerdictReason(verdict) };
    };

    let state = judge();
    const last = receipts.at(-1);
    const refusal = state.verdict.kind === "declined" || state.verdict.kind === "unavailable";
    // An answer that a change of the base overtook was counted as a round when it came.
    const answered =
      outdated() && last !== undefined && isAnswer(reviewer.verdictAt(run.activity, head, last));
    if (last !== undefined && !answered && (refusal || state.silent)) {
      unanswered.push(summonKey(id, head, last.attempt));
    }
    const next =
      summons.unsettled !== null
        ? { action: "summon" as const, attempt: summons.unsettled.attempt }
        : decideSummon({ policy, head, receipts, ...state });
    if (next.action === "summon" && ctx === undefined) due.push(id);
    if (ctx !== undefined && next.action === "summon") {
      const receipt = await summon(run, reviewer, next.attempt, summons.unsettled, ctx);
      summoned.push(id);
      receipts = [...receipts, receipt];
      // Why the answer before this request did not count is still worth saying.
      const { reason: before } = state;
      state = judge();
      state = { ...state, reason: state.reason ?? before };
    }
    const { verdict: said, silent, reason } = state;
    const again = canSummonAgain(policy, receipts, head);
    members.push({ id, verdict: said, silent, canSummonAgain: again });
    const askedTwice = receipts.some((one) => one.head === head && one.attempt > 1);
    // The agent's account has no quota left, for example.
    const paused = pauseEnd !== null && pauseEnd.getTime() > now.getTime();
    const late = silent || askedTwice || paused;
    seenInTime.push({ id, verdict: said, silent: late, canSummonAgain: again });
    if (reason !== null) uncounted.push(`${id}: ${reason}`);
    if (heldBack && isAnswer(state.verdict)) unrequested.push(id);
    else if (heldBack && receipts.length > 0) unasked.push(id);

    const request = receipts.at(-1);
    if (runHere && request !== undefined && state.verdict.kind === "none" && !state.silent) {
      toRun.push({ reviewerId: id, attempt: request.attempt });
      if (request.attempt === asking?.attempt && pauseEnd !== null) pauses.push(pauseEnd.getTime());
    }

    const asked = newest();
    const minutes = reviewer.policy.silenceMinutes;
    const waiting = state.verdict.kind === "none" || state.verdict.kind === "pending";
    if (!heldBack && asked !== null && minutes > 0 && waiting && !state.silent) {
      const at = new Date(Date.parse(timed(asked).at) + minutes * 60_000);
      if (nextSilenceAt === null || at < nextSilenceAt) nextSilenceAt = at;
    }
  }
  const verdict = evaluateChain(setup.chain, members, head);
  return {
    ...{ verdict, members, summoned, due, unanswered, toRun, unasked, unrequested, uncounted },
    nextSilenceAt,
    late: isLate(setup.chain, seenInTime, head),
    pausedUntil: pauses.length === 0 ? null : new Date(Math.max(...pauses)),
  };
}

/**
 * Spends one count of `step` at `head` for the thing named by `key` (a round,
 * a summon that ended without a verdict), once however often it is seen. The
 * loop governor reads the counts.
 *
 * Invariant: spent first, noted second. A crash in between can count one
 * thing twice, never zero times, so the loop stays bounded.
 */
export async function spendOnce(
  deps: StageDeps,
  target: Scope,
  what: {
    readonly threadKey: string;
    readonly head: string;
    readonly step: string;
    readonly key: string;
  },
): Promise<void> {
  const { threadKey, head, step, key } = what;
  const spent = { threadKey, kind: step, key: `${head}:${key}`, head };
  if (await isDone(deps, target, spent)) return;
  await deps.agentStep.steps.spend({ threadKey, headSha: head, step });
  await markDone(deps, target, spent);
}

/** Sends one summon through the effect ledger, or records what would be sent in shadow mode. Returns its receipt. */
async function summon(
  run: ChainRun,
  reviewer: ExternalReviewer,
  attempt: number,
  prior: Unsettled | null,
  ctx: HandlerContext,
): Promise<SummonReceipt> {
  const { deps, target, threadKey, setup } = run;
  const { host, pr: ref, settings } = target;
  const head = run.activity.head;
  const live = writeModeOf(host, target.repo) === "live";
  const key = summonKey(reviewer.id, head, attempt);
  const prTarget: Target = { kind: "pr", ...ref };
  const self = deps.self(host.forgeId).accountIds;
  const isOwn = (comment: Comment): boolean =>
    comment.author.id !== undefined && self.includes(comment.author.id);
  const taken = async (): Promise<string[]> => {
    const ids: string[] = [];
    const retries = await retriesGranted(deps.effects, threadKey, head);
    for (const other of setup.chain.reviewers) {
      const member = setup.reviewers.get(other);
      const max = member === undefined ? 0 : grantedPolicy(member, retries).maxSummonsPerHead;
      for (let n = 1; n <= max; n += 1) {
        const otherKey = summonKey(other, head, n);
        if (otherKey === key) continue;
        const id = (await deps.effects.get(threadKey, SUMMON_COMMENT_EFFECT, otherKey))?.detail?.[
          "commentId"
        ];
        if (typeof id === "string") ids.push(id);
      }
    }
    return ids;
  };
  const record = summonRecord(deps.effects, threadKey, { key, head }, taken, live);
  const asked: { text?: string } = {};
  // Built only by the reviewers' own helper, from the guarded host: a summon obeys the write mode.
  const context = createSummonContext(host, {
    pr: ref,
    head,
    attempt,
    now: deps.clock.now(),
    markerNamespace: settings.markerNamespace ?? "hail",
    summonRecord: record,
    listOwnComments: async () => (await host.comments.list(prTarget)).filter(isOwn),
    outbound: (body) => {
      const { text } = guardOutbound(body, {
        origin: "host",
        maxChars: DEFAULT_MAX_COMMENT_CHARS,
        commandTags: Object.values(settings.tags),
      });
      asked.text = text;
      return text;
    },
  });

  /**
   * Settles an earlier attempt whose outcome was never learned by reading the
   * forge and the stores now: the summon arrived when its comment is on
   * record, when the reviewer is among the requested reviewers, or when the
   * reviewer has anything at this head (a review, a check, a recorded agent
   * review). Only when none of that is found does the reviewer run again,
   * and a comment-summoned reviewer then reads its own comment back first.
   */
  const probe = async (): Promise<EffectProbe<SummonReceipt>> => {
    if ((await record.read())?.state === "posted") return { happened: true };
    const pull = await host.prs.get(ref);
    if (pull.headSha !== head) return { happened: false };
    if (pull.requestedReviewers.some((actor) => reviewer.isMine(actor))) return { happened: true };
    const fresh = await readActivity(deps, host, pull, threadKey);
    // A plain "commented" review is no verdict, but it does prove the request arrived.
    const reviewed = fresh.reviews.some(
      (review) => reviewer.isMine(review.author) && review.commit === head,
    );
    // An answer to an earlier summon proves nothing about a later one.
    const since =
      attempt > 1 && prior !== null ? { head, attempt, at: prior.since.toISOString() } : null;
    return {
      happened:
        (attempt === 1 && reviewed) || reviewer.verdictAt(fresh, head, since).kind !== "none",
    };
  };

  const named = { threadKey, kind: SUMMON_EFFECT, key, head };
  const ask = (): Promise<SummonReceipt> => reviewer.summon(context);
  const wanted = async (): Promise<void> => {
    await stopIfOff(deps, ctx, target, threadKey);
    await requireConsent(deps, ref);
  };
  const result = await effect(deps, ctx, target, named, ask, probe, wanted);
  if (result.status === "not-owned") throw ownershipLost();
  // Answers that arrived after an earlier attempt count: the receipt keeps the earliest time.
  const at =
    prior?.sent === true || result.status === "already"
      ? (prior?.since ?? context.now)
      : context.now;
  const heldBack =
    result.status === "shadowed" && asked.text !== undefined ? shadowText(asked.text) : {};
  await describeEffect(deps, target, named, { at: at.toISOString(), ...heldBack });
  return { head, attempt, at: at.toISOString() };
}

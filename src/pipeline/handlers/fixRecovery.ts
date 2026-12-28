/**
 * The answer of a fix round, kept from before the push until it is posted.
 *
 * A worker that dies after the push loses its memory of what the fixer said,
 * and the round is not run again: the head has moved. So the answer is in
 * the ledger before the push, and the next job at the pushed head posts what
 * is missing.
 */
import { z } from "zod";

import { classifyError } from "../../core/types.js";
import type { HandlerContext, JsonObject } from "../../core/types.js";
import type { PullRequest } from "../../forge/types.js";
import { buildNotice } from "../notices.js";
import type { CheckedFixResult } from "../protocol/parse.js";
import type { Scope } from "./common.js";
import { isDone, markDone } from "./effect.js";
import {
  answerThreads,
  FIX_POST_EFFECT,
  judgeClaims,
  MAX_REPLIES,
  MAX_REPLY_CHARS,
  postFixSummary,
  renderFixSummary,
} from "./fixAfter.js";
import type { HandlerDeps } from "./deps.js";
import { fixTrust, readableThreads } from "./fixThreads.js";
import { agentStepDeps } from "./ports.js";
import type { AgentStepDeps, AgentStepSettings } from "./ports.js";
import { ConsentWithdrawnError, readConsentOrRetry } from "./post.js";
import { postNotice } from "./postNotice.js";
import { stepSettingsOf } from "./shared.js";
import type { ShownText } from "./threadVoices.js";

/** The record of a round's answer, keyed by the head the round pushes. */
export const FIX_ANSWER_EFFECT = "fix-answer";
/**
 * The record that Hail stopped trying to post a kept answer, keyed by the same
 * head, with the reason. One per head is one per round: the head is the commit
 * the round itself made, and a round that pushes nothing, or runs in shadow
 * mode, keeps no answer.
 */
export const FIX_ANSWER_ENDED_EFFECT = "fix-answer-ended";
/** The step under which failed tries to post a kept answer are counted per head. */
const RECOVERY_STEP = "fix-answer-post";
/** The failed try that is the last one. An agent job is tried twice, and its last try must get past this. */
const LAST_TRY = 2;

const MAX_KEPT_DISPOSITIONS = 100;
const text = z.string();
const keptAnswer = z.object({
  summary: text,
  threadReplies: z.array(z.object({ threadId: text, body: text, resolves: z.boolean() })),
  dispositions: z.array(
    z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("fixed"), finding: text, sha: text }),
      z.object({ kind: z.literal("declined"), finding: text, reason: text, specRef: text }),
      z.object({ kind: z.literal("deferred"), finding: text, note: text, tracking: text }),
      z.object({
        kind: z.literal("no-change"),
        finding: text,
        ground: z.enum(["not-ours", "needs-person", "repo-rule", "not-a-problem"]),
        reason: text,
        source: text,
      }),
    ]),
  ),
  internalIds: z.array(text),
  threadIds: z.array(text),
  // Absent in a record of an earlier version: then nothing is known to have been shown.
  shown: z.record(text, z.array(z.object({ id: text, digest: text }))).default({}),
  unanswered: z.array(text),
});

/** What of a round is kept. The text is the agent's and is guarded when it is posted, like any other. */
export interface KeptAnswer {
  readonly result: Pick<CheckedFixResult, "summary" | "threadReplies" | "dispositions">;
  /** The finding ids of the internal review, which no thread id may be mistaken for. */
  readonly internalIds: readonly string[];
  /** The threads whose text the fixer could read. */
  readonly threadIds: readonly string[];
  /** What the fixer was shown of each of them, by thread id. */
  readonly shown: Readonly<Record<string, readonly ShownText[]>>;
  readonly unanswered: readonly string[];
}

/**
 * Keeps the answer of the round that is about to push `head`.
 *
 * Invariant: called before the push, so a pushed head always has its answer.
 * One for a commit that never arrives is never read: no pull request has
 * that head.
 */
export function keepAnswer(
  deps: AgentStepDeps,
  scope: Scope,
  threadKey: string,
  head: string,
  kept: KeptAnswer,
): Promise<void> {
  const { summary, threadReplies, dispositions } = kept.result;
  const detail: JsonObject = {
    summary: summary.slice(0, MAX_REPLY_CHARS),
    threadReplies: threadReplies.slice(0, MAX_REPLIES).map((reply) => ({
      threadId: reply.threadId,
      body: reply.body.slice(0, MAX_REPLY_CHARS),
      resolves: reply.resolves,
    })),
    dispositions: dispositions.slice(0, MAX_KEPT_DISPOSITIONS).map((item): JsonObject => {
      const { finding } = item;
      switch (item.kind) {
        case "fixed":
          return { kind: item.kind, finding, sha: item.sha };
        case "declined":
          return { kind: item.kind, finding, reason: item.reason, specRef: item.specRef };
        case "deferred":
          return { kind: item.kind, finding, note: item.note, tracking: item.tracking };
        case "no-change":
          return {
            kind: item.kind,
            finding,
            ground: item.ground,
            reason: item.reason,
            source: item.source,
          };
      }
    }),
    internalIds: [...kept.internalIds],
    threadIds: [...kept.threadIds],
    shown: Object.fromEntries(
      Object.entries(kept.shown).map(([id, texts]) => [id, texts.map((one) => ({ ...one }))]),
    ),
    unanswered: [...kept.unanswered],
  };
  return markDone(deps.kit, scope, { threadKey, kind: FIX_ANSWER_EFFECT, key: head, head }, detail);
}

/**
 * True when a round of Hail's pushed `head`, its summary, which is written
 * last, is missing, and Hail still tries to post it.
 */
async function isLost(
  kit: HandlerDeps,
  scope: Scope,
  threadKey: string,
  head: string,
): Promise<boolean> {
  const key = { threadKey, key: head, head };
  if (!(await isDone(kit, scope, { ...key, kind: FIX_ANSWER_EFFECT }))) return false;
  if (await isDone(kit, scope, { ...key, kind: FIX_POST_EFFECT })) return false;
  return !(await isDone(kit, scope, { ...key, kind: FIX_ANSWER_ENDED_EFFECT }));
}

/**
 * {@link finishLostRound} for a stage that is no agent step (the external
 * review, the gate) and so has read neither consent nor the agent settings.
 * Without a fixer's or a reviewer's job at the head, this is the only one
 * that can post the answer before the merge.
 *
 * Invariant: consent is read here, and without it nothing is posted. The
 * stage itself is not stopped: it makes its own checks.
 */
export async function finishLostRoundAtStage(
  kit: HandlerDeps,
  ctx: HandlerContext,
  scope: Scope,
  pull: PullRequest,
): Promise<void> {
  const { threadKey } = ctx.job;
  const head = pull.headSha;
  if (!(await isLost(kit, scope, threadKey, head))) return;
  const deps = agentStepDeps(kit);
  const settings = stepSettingsOf(deps, scope);
  if (settings === null || !(await readConsentOrRetry(kit, scope.pr)).granted) return;
  await finishLostRound(deps, {
    ...{ ctx, scope, threadKey, head, settings },
    specLines: async () => (await deps.instructionsFor(pull)).specLines,
  });
}

/**
 * Posts what a round that pushed `head` did not get to post: its thread
 * replies and its summary. Does nothing when no round of Hail's pushed this
 * head or its summary, which is written last, is already posted.
 *
 * Invariants:
 * - The caller has just read consent. The summary re-reads it as well.
 * - Each reply goes through the same once-only effect as in the round
 *   itself, settled by reading the reply's marker back, so one that was
 *   posted before the crash is not posted again.
 * - No claim counts as verified: the checkout the round measured is gone. The
 *   replies say so and no thread is resolved on a `fixed` claim.
 * - Only a thread the fixer could read then, and may read now, is answered.
 *   What somebody wrote or changed there since then is not overruled.
 * - It holds back replies, never the stage. A failure that may pass is tried
 *   again once, by a retry of the job. After that, and at once when the
 *   record cannot be read or the code host refuses for good, the recovery of
 *   this head ends: see {@link giveUp}.
 * - An `off` that is found on the way ends the job, not only the recovery.
 * - Losing the lease or the repository, a rate limit and a stopping worker
 *   are no failures of the recovery: they end the job as anywhere else.
 */
export async function finishLostRound(deps: AgentStepDeps, at: LostRound): Promise<void> {
  const { ctx, threadKey, head } = at;
  if (!(await isLost(deps.kit, at.scope, threadKey, head))) return;
  try {
    await recover(deps, at);
  } catch (error) {
    // Consent went away: no failure of the recovery, and the caller must not go on either.
    if (error instanceof ConsentWithdrawnError) throw error;
    const { retryClass } = classifyError(error);
    if (ctx.signal.aborted || (retryClass !== "transient" && retryClass !== "fatal")) throw error;
    if (retryClass === "transient") {
      const tries = await deps.steps.spend({ threadKey, headSha: head, step: RECOVERY_STEP });
      if (tries < LAST_TRY) throw error;
    }
    await giveUp(deps, at, retryClass === "fatal" ? "refused" : "failed-again", error);
  }
}

/** A pushed head whose answer is not posted, and the job that found it. */
interface LostRound {
  readonly ctx: HandlerContext;
  readonly scope: Scope;
  readonly threadKey: string;
  readonly head: string;
  readonly settings: AgentStepSettings;
  specLines(): Promise<readonly string[]>;
}

/**
 * Ends the recovery at a head for good: one notice, one record, one log event.
 *
 * Invariants:
 * - Nothing counts as answered: no reply and no resolve is recorded here, and
 *   the gate reads the threads from the code host.
 * - The notice comes first and is posted once, so a crash in between repeats
 *   nothing and loses nothing. One that cannot be posted either is logged and
 *   does not stop the pull request.
 */
async function giveUp(
  deps: AgentStepDeps,
  { ctx, scope, threadKey, head }: LostRound,
  reason: "refused" | "failed-again" | "unreadable",
  error?: unknown,
): Promise<void> {
  const notice = buildNotice({
    kind: "job-failed",
    threadKey,
    head,
    reason: "fix-answer-not-posted",
    what: "The fix at this commit was pushed, but what the fixer answered could not be posted in full. The pull request goes on without it.",
    why: "The worker stopped after the push, and posting the answer afterwards failed.",
    actions: ["Read the commit, and answer the review threads that are still open."],
  });
  let told: string;
  try {
    told = await postNotice(deps.kit, ctx, scope, notice);
  } catch (failure) {
    if (failure instanceof ConsentWithdrawnError) throw failure;
    const { retryClass } = classifyError(failure);
    if (ctx.signal.aborted || (retryClass !== "transient" && retryClass !== "fatal")) throw failure;
    told = "failed";
  }
  const key = { threadKey, kind: FIX_ANSWER_ENDED_EFFECT, key: head, head };
  await markDone(deps.kit, scope, key, { reason });
  const name = error instanceof Error ? { error: error.name } : {};
  ctx.log.event("fix.answer.given-up", { head, reason, notice: told, ...name });
}

async function recover(deps: AgentStepDeps, at: LostRound): Promise<void> {
  const { ctx, scope, threadKey, head, settings } = at;
  const fix = deps.fixSettingsFor(scope.repo);
  if (fix === null) return;
  const row = await deps.kit.effects.get(threadKey, FIX_ANSWER_EFFECT, head);
  const read = keptAnswer.safeParse(row?.detail);
  if (!read.success) {
    await giveUp(deps, at, "unreadable");
    return;
  }
  const { summary, threadReplies, dispositions, internalIds, threadIds, unanswered } = read.data;
  const { shown } = read.data;
  const unmeasured = {
    observeClaim: () =>
      Promise.resolve({ shaOnBranch: null, testExists: null, run: { kind: "not-run" as const } }),
    // The checkout is gone, so the source file cannot be looked up: an `infra-error`, not a refusal.
    sourceFile: () => Promise.reject(new Error("the checkout is gone")),
  };
  const judged = await judgeClaims(unmeasured, { dispositions }, await at.specLines(), fix);
  const threads = await readableThreads(
    (await scope.host.threads.list(scope.pr)).filter(({ id }) => threadIds.includes(id)),
    deps.kit.self(scope.repo.forgeId).accountIds,
    fixTrust(deps.kit, scope),
  );
  // What was written since the round read the threads is not what the fixer answered.
  const readable = threads
    .filter(({ body }) => body !== null)
    .map((thread) => ({ ...thread, shown: shown[thread.id] ?? [] }));
  const audience = { ctx, scope, threadKey, newHead: head };
  await answerThreads(
    deps,
    audience,
    { threadReplies },
    internalIds,
    judged,
    settings,
    fix,
    readable,
  );
  await postFixSummary(
    deps,
    audience,
    renderFixSummary(head, summary, judged, unanswered, settings),
  );
  ctx.log.event("fix.answer.recovered", { head, replies: threadReplies.length });
}

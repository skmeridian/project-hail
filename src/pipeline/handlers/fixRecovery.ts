/**
 * The answer of a fix round, kept from before the push until it is posted.
 *
 * A worker that dies after the push loses its memory of what the fixer said,
 * and the round is not run again: the head has moved. So the answer is in
 * the ledger before the push, and the next job at the pushed head posts what
 * is missing.
 */
import { z } from "zod";

import type { HandlerContext, JsonObject } from "../../core/types.js";
import type { PullRequest } from "../../forge/types.js";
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
import { readConsentOrRetry } from "./post.js";
import { stepSettingsOf } from "./shared.js";

/** The record of a round's answer, keyed by the head the round pushes. */
export const FIX_ANSWER_EFFECT = "fix-answer";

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
    ]),
  ),
  internalIds: z.array(text),
  threadIds: z.array(text),
  unanswered: z.array(text),
});

/** What of a round is kept. The text is the agent's and is guarded when it is posted, like any other. */
export interface KeptAnswer {
  readonly result: Pick<CheckedFixResult, "summary" | "threadReplies" | "dispositions">;
  /** The finding ids of the internal review, which no thread id may be mistaken for. */
  readonly internalIds: readonly string[];
  /** The threads whose text the fixer could read. */
  readonly threadIds: readonly string[];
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
      }
    }),
    internalIds: [...kept.internalIds],
    threadIds: [...kept.threadIds],
    unanswered: [...kept.unanswered],
  };
  return markDone(deps.kit, scope, { threadKey, kind: FIX_ANSWER_EFFECT, key: head, head }, detail);
}

/** True when a round of Hail's pushed `head` and its summary, which is written last, is missing. */
async function isLost(
  kit: HandlerDeps,
  scope: Scope,
  threadKey: string,
  head: string,
): Promise<boolean> {
  const key = { threadKey, key: head, head };
  if (!(await isDone(kit, scope, { ...key, kind: FIX_ANSWER_EFFECT }))) return false;
  return !(await isDone(kit, scope, { ...key, kind: FIX_POST_EFFECT }));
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
 * - A record that cannot be read is logged and skipped: it holds back
 *   replies, not the review of the head.
 */
export async function finishLostRound(
  deps: AgentStepDeps,
  at: {
    readonly ctx: HandlerContext;
    readonly scope: Scope;
    readonly threadKey: string;
    readonly head: string;
    readonly settings: AgentStepSettings;
    specLines(): Promise<readonly string[]>;
  },
): Promise<void> {
  const { ctx, scope, threadKey, head, settings } = at;
  if (!(await isLost(deps.kit, scope, threadKey, head))) return;
  const fix = deps.fixSettingsFor(scope.repo);
  if (fix === null) return;
  const row = await deps.kit.effects.get(threadKey, FIX_ANSWER_EFFECT, head);
  const read = keptAnswer.safeParse(row?.detail);
  if (!read.success) {
    ctx.log.event("fix.answer.unreadable", { head });
    return;
  }
  const { summary, threadReplies, dispositions, internalIds, threadIds, unanswered } = read.data;
  const unmeasured = {
    observeClaim: () =>
      Promise.resolve({ shaOnBranch: null, testExists: null, run: { kind: "not-run" as const } }),
  };
  const judged = await judgeClaims(unmeasured, { dispositions }, await at.specLines(), fix);
  const threads = await readableThreads(
    (await scope.host.threads.list(scope.pr)).filter(({ id }) => threadIds.includes(id)),
    deps.kit.self(scope.repo.forgeId).accountIds,
    fixTrust(deps.kit, scope),
  );
  const readable = threads.filter(({ body }) => body !== null);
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

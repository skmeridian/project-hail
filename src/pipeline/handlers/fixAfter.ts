/**
 * What the host does after a fix was pushed: judge the fixer's claims
 * against what it measured, post the replies and the summary, and resolve
 * only the threads whose claims held.
 */
import type { HandlerContext } from "../../core/types.js";
import type { ReviewThread } from "../../forge/types.js";
import { guardOutbound } from "../outboundGuard.js";
import { decideThreadResolution, judgeDecline, judgeFixClaim } from "../protocol/claims.js";
import type { CheckedFixResult } from "../protocol/parse.js";
import type { FixClaimCheck } from "../types.js";
import type { Scope } from "./common.js";
import { effect } from "./effect.js";
import type { FixCheckout, FixSettings } from "./fixPorts.js";
import type { AgentStepDeps, AgentStepSettings } from "./ports.js";
import { postOnce } from "./post.js";
import type { PostResult } from "./post.js";

/** Effect kinds of the fix step's outward writes. */
export const FIX_POST_EFFECT = "fix-post";
export const THREAD_REPLY_EFFECT = "thread-reply";
export const THREAD_RESOLVE_EFFECT = "thread-resolve";

/** The host's judgement of one disposition. */
export interface JudgedClaim {
  readonly finding: string;
  readonly claimed: "fixed" | "declined" | "deferred";
  /** `verified` and `accepted` close the finding; everything else leaves it open. */
  readonly judgement:
    | FixClaimCheck["kind"]
    /** A decline that cites a trusted instruction line, and one that does not. */
    | "accepted"
    | "rejected"
    | "deferred";
  /** Stable lowercase code for a claim that did not hold. */
  readonly reason?: string;
}

/**
 * Judges every disposition of a fix result.
 *
 * Invariant: a claim is verified by what the host measured on the pushed
 * branch, never by its wording; a decline counts only against a trusted
 * instruction line; a deferral closes nothing. A measurement that could not
 * be made is an `infra-error`, never verified and never refuted.
 */
export async function judgeClaims(
  checkout: Pick<FixCheckout, "observeClaim">,
  result: Pick<CheckedFixResult, "dispositions">,
  specLines: readonly string[],
  settings: FixSettings,
): Promise<JudgedClaim[]> {
  const judged: JudgedClaim[] = [];
  for (const claim of result.dispositions) {
    if (claim.kind === "deferred") {
      judged.push({ finding: claim.finding, claimed: "deferred", judgement: "deferred" });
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
        ...(decline.kind === "rejected" ? { reason: decline.reason } : {}),
      });
      continue;
    }
    let check: FixClaimCheck;
    try {
      const observed = await checkout.observeClaim({
        sha: claim.sha,
        ...(claim.test === undefined ? {} : { test: claim.test }),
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
    });
  }
  return judged;
}

/**
 * The judgement a thread reply rests on. A reply does not name the finding
 * it answers, so it rests on all of them: one claim that did not hold keeps
 * every thread open.
 */
export function overallClaim(judged: readonly JudgedClaim[]): FixClaimCheck["kind"] | null {
  const failed = (claim: JudgedClaim): boolean =>
    claim.judgement === "refuted" || claim.judgement === "rejected";
  if (judged.some(failed)) return "refuted";
  if (judged.some((claim) => claim.judgement === "infra-error")) return "infra-error";
  const closed = judged.some(
    (claim) => claim.judgement === "verified" || claim.judgement === "accepted",
  );
  return closed ? "verified" : null;
}

const MAX_REPLIES = 20;
const MAX_REPLY_CHARS = 4_000;

/** Where the outward writes of one fix go. */
export interface FixAudience {
  readonly ctx: HandlerContext;
  readonly scope: Scope;
  readonly threadKey: string;
  /** The head the fix was pushed as. */
  readonly newHead: string;
}

/** True when the thread carries this exact reply, published, by one of the bot's own account ids. */
const published = (
  thread: ReviewThread | undefined,
  selfIds: readonly string[],
  text: string,
): boolean =>
  thread?.replies.some((reply) => {
    const id = reply.author?.id;
    return reply.published && id !== undefined && selfIds.includes(id) && reply.body === text;
  }) === true;

/**
 * Posts the fixer's thread replies and resolves the threads that earned it.
 *
 * Invariants:
 * - The agent never replies or resolves: the host posts each reply once,
 *   through the kit's `effect()` (ownership, lease, shadow mode), after the
 *   outbound guard. A reply counts as posted only when it is read back as
 *   written by the bot's own account id.
 * - A thread is resolved only when the fixer asked, the claims held, the
 *   reply was read back as published, and the repository lets the host
 *   resolve that thread. A reply to a thread the host does not know, or one
 *   already resolved, is dropped.
 *
 * @returns how many threads were resolved.
 */
export async function answerThreads(
  deps: AgentStepDeps,
  to: FixAudience,
  result: Pick<CheckedFixResult, "threadReplies">,
  claim: ReturnType<typeof overallClaim>,
  settings: AgentStepSettings,
  fix: FixSettings,
): Promise<number> {
  const { ctx, scope, threadKey, newHead } = to;
  const { host, pr } = scope;
  const selfIds = deps.kit.self(scope.repo.forgeId).accountIds.filter((id) => id !== "");
  if (result.threadReplies.length === 0) return 0;
  const open = new Map(
    (await host.threads.list(pr))
      .filter((thread) => !thread.resolved)
      .map((thread) => [thread.id, thread]),
  );
  let resolved = 0;
  for (const reply of result.threadReplies.slice(0, MAX_REPLIES)) {
    const thread = open.get(reply.threadId);
    if (thread === undefined) {
      ctx.log.event("fix.reply.dropped", { reason: "unknown-or-resolved-thread" });
      continue;
    }
    const text = guardOutbound(reply.body, {
      origin: "untrusted",
      maxChars: MAX_REPLY_CHARS,
      commandTags: settings.commandTags,
    }).text;
    const readBack = async (): Promise<boolean | null> => {
      try {
        const threads = await host.threads.list(pr);
        return published(
          threads.find((item) => item.id === thread.id),
          selfIds,
          text,
        );
      } catch {
        return null;
      }
    };
    const replied = await effect(
      deps.kit,
      ctx,
      scope,
      { threadKey, kind: THREAD_REPLY_EFFECT, key: `${newHead}:${thread.id}`, head: newHead },
      () => host.threads.reply(pr, thread.id, text),
      async () => ({ happened: (await readBack()) === true }),
    );
    // Held back by shadow mode or by a lost ownership: nothing exists to resolve on.
    if (replied.status === "shadowed" || replied.status === "not-owned") continue;
    const decision = decideThreadResolution({
      requested: reply.resolves,
      claim,
      replyPublished: await readBack(),
    });
    const canResolve = host.threads.setResolved !== undefined;
    if (!decision.resolve || !fix.mayResolveThread(thread) || !canResolve) {
      ctx.log.event("fix.thread.left-open", {
        reason: decision.resolve ? "not-resolvable-by-host" : decision.reason,
      });
      continue;
    }
    const done = await effect(
      deps.kit,
      ctx,
      scope,
      { threadKey, kind: THREAD_RESOLVE_EFFECT, key: thread.id, head: newHead },
      async () => {
        await host.threads.setResolved?.(pr, thread.id, true);
      },
      async () => {
        const threads = await host.threads.list(pr);
        return { happened: threads.find((item) => item.id === thread.id)?.resolved === true };
      },
    );
    if (done.status === "shadowed" || done.status === "not-owned") continue;
    resolved += 1;
  }
  return resolved;
}

const short = (sha: string): string => sha.replace(/[^0-9A-Za-z]/gu, "").slice(0, 12);

/** The first line of a fix summary; also how a posted summary is found again. */
export function fixHeading(newHead: string): string {
  return `**Fix pushed as \`${short(newHead)}\`**`;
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
): string {
  const id = (text: string): string => text.replace(/[^0-9A-Za-z_-]/gu, "").slice(0, 40);
  const lines = [
    fixHeading(newHead),
    "",
    guardOutbound(summary.trim(), {
      origin: "untrusted",
      maxChars: 2_000,
      commandTags: settings.commandTags,
    }).text,
  ];
  if (judged.length > 0) lines.push("", "What the host found:");
  for (const claim of judged) {
    const why = claim.reason === undefined ? "" : ` (${id(claim.reason)})`;
    lines.push(`- ${id(claim.finding)}: claimed ${claim.claimed}, ${claim.judgement}${why}`);
  }
  if (unanswered.length > 0) {
    lines.push("", `Not answered by the fixer: ${unanswered.map(id).join(", ")}`);
  }
  return lines.join("\n");
}

/**
 * Posts the fix summary once per pushed head through the kit's `postOnce`:
 * consent re-read, ownership and lease fenced, an unknown outcome settled by
 * reading the bot's own comment back.
 */
export function postFixSummary(
  deps: AgentStepDeps,
  to: FixAudience,
  body: string,
): Promise<PostResult> {
  const needle = fixHeading(to.newHead);
  return postOnce(deps.kit, to.ctx, to.scope, {
    threadKey: to.threadKey,
    effectKind: FIX_POST_EFFECT,
    effectKey: to.newHead,
    head: to.newHead,
    body,
    isThisPost: (comment) => comment.body.includes(needle),
  });
}

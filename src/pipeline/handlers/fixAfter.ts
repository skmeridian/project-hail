/**
 * What the host does after a fix was pushed: judge the fixer's claims
 * against what it measured, post the replies and the summary, and resolve
 * only the threads whose claims held.
 */
import type { HandlerContext } from "../../core/types.js";
import type { ReviewThread } from "../../forge/types.js";
import { formatMarker } from "../../util/markers.js";
import { guardOutbound } from "../outboundGuard.js";
import { decideThreadResolution, judgeDecline, judgeFixClaim } from "../protocol/claims.js";
import type { CheckedFixResult } from "../protocol/parse.js";
import { FINGERPRINT_LINE_WINDOW } from "../types.js";
import type { Finding, FixClaimCheck } from "../types.js";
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

/** The part of a finding that places it in the diff. */
type Placed = Pick<Finding, "id" | "file" | "line">;

/**
 * The findings a review thread is about: those on the thread's file within
 * a few lines of it. A reply does not name a finding, and the host does not
 * take the fixer's word for which one it answers, so the link is computed
 * from positions the host already holds. A thread with no position, or a
 * finding with none, links to nothing.
 */
export function findingsOfThread(
  thread: Pick<ReviewThread, "path" | "line">,
  findings: readonly Placed[],
): string[] {
  const { path, line } = thread;
  if (path === null || line === null) return [];
  return findings
    .filter(
      (finding) =>
        finding.file === path &&
        finding.line !== undefined &&
        Math.abs(finding.line - line) <= FINGERPRINT_LINE_WINDOW,
    )
    .map((finding) => finding.id);
}

/**
 * The judgement one thread's reply rests on: that of the thread's own
 * findings and of no other.
 *
 * Invariant: a thread is closed only by its own findings. Every one of them
 * must be verified (or its decline accepted); a refuted claim, a rejected
 * decline or an unmeasurable claim among them says so; a deferred or
 * unanswered finding, or a thread no finding maps to, is "no claim" and the
 * thread stays open. Another finding's verified fix never counts.
 */
export function claimForThread(
  findingIds: readonly string[],
  judged: readonly JudgedClaim[],
): FixClaimCheck["kind"] | "accepted" | null {
  if (findingIds.length === 0) return null;
  const own = findingIds.map((id) => judged.find((claim) => claim.finding === id));
  const kinds = own.map((claim) => claim?.judgement ?? "deferred");
  if (kinds.some((kind) => kind === "refuted" || kind === "rejected")) return "refuted";
  if (kinds.includes("infra-error")) return "infra-error";
  if (kinds.includes("deferred")) return null;
  return kinds.every((kind) => kind === "accepted") ? "accepted" : "verified";
}

const MAX_REPLIES = 20;
const MAX_REPLY_CHARS = 4_000;

/** Where the outward writes of one fix go. */
export interface FixAudience {
  readonly ctx: HandlerContext;
  readonly scope: Scope;
  readonly threadKey: string;
  /** The head the fix round ended at: the pushed head, or the unchanged one. */
  readonly newHead: string;
}

const cleanId = (text: string): string => text.replace(/[^0-9A-Za-z_-]/gu, "").slice(0, 40);

/** One host-written statement per finding: what was claimed and what the host found. */
function statement(claim: JudgedClaim): string {
  const why = claim.reason === undefined ? "" : ` (${cleanId(claim.reason)})`;
  return `${cleanId(claim.finding)}: claimed ${claim.claimed}, ${claim.judgement}${why}`;
}

/** The effect kind and marker kind of a thread reply. */
const REPLY_MARKER = "fix-reply";

/**
 * Renders a thread reply in its canonical form: a host-written first line
 * that states what the host found for the thread's own findings, then the
 * fixer's text through the outbound guard, then (where the forge keeps
 * hidden markers) a marker naming the head and the thread.
 *
 * Invariant: what people read first is the host's judgement, never the
 * fixer's claim, and the marker is what a read-back looks for.
 */
export function renderThreadReply(
  reply: { readonly threadId: string; readonly body: string },
  own: readonly JudgedClaim[],
  newHead: string,
  settings: Pick<AgentStepSettings, "markerNamespace" | "commandTags">,
): string {
  const first =
    own.length === 0
      ? "**Hail:** no finding of the last review maps to this thread; the reply below is the fixer's own and the thread stays open."
      : `**Hail:** ${own.map(statement).join("; ")}.`;
  const text = guardOutbound(reply.body, {
    origin: "untrusted",
    maxChars: MAX_REPLY_CHARS,
    commandTags: settings.commandTags,
  }).text;
  const marker = replyMarker(reply.threadId, newHead, settings);
  return [first, "", text, ...(marker === null ? [] : ["", marker])].join("\n");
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
 * True when the thread carries this round's reply: published, written by one
 * of the bot's own account ids, and carrying the hidden marker for this head
 * and thread. The body is not compared: a forge may normalise text it
 * stores. Where the forge keeps no markers, the host-written first line
 * stands in for one.
 */
function published(
  thread: ReviewThread | undefined,
  selfIds: readonly string[],
  needle: string,
): boolean {
  return (
    thread?.replies.some((reply) => {
      const id = reply.author?.id;
      return (
        reply.published && id !== undefined && selfIds.includes(id) && reply.body.includes(needle)
      );
    }) === true
  );
}

/**
 * Posts the fixer's thread replies and resolves the threads that earned it.
 *
 * Invariants:
 * - The agent never replies or resolves: the host posts each reply once,
 *   through the kit's `effect()` (ownership, lease, shadow mode), after the
 *   outbound guard. A reply counts as posted only when it is read back as
 *   written by the bot's own account id.
 * - A thread is resolved only when the fixer asked, the claims for THAT
 *   thread's findings held (`claimForThread`), the reply was read back as
 *   published, and the repository lets the host resolve that thread. A reply
 *   to a thread the host does not know, or one already resolved, is dropped.
 * - In shadow mode nothing is sent: the reply and the resolve it would have
 *   earned are both logged as `effect.would`.
 *
 * @returns how many threads were resolved.
 */
export async function answerThreads(
  deps: AgentStepDeps,
  to: FixAudience,
  result: Pick<CheckedFixResult, "threadReplies">,
  findings: readonly Placed[],
  judged: readonly JudgedClaim[],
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
    const ids = findingsOfThread(thread, findings);
    const own = judged.filter((claim) => ids.includes(claim.finding));
    const text = renderThreadReply(reply, own, newHead, settings);
    const needle = replyMarker(thread.id, newHead, settings) ?? text.split("\n", 1)[0] ?? text;
    const readBack = async (): Promise<boolean | null> => {
      try {
        const threads = await host.threads.list(pr);
        return published(
          threads.find((item) => item.id === thread.id),
          selfIds,
          needle,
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
    if (replied.status === "not-owned") continue;
    // In shadow mode no reply exists to read back; the resolve it would earn is logged the same way.
    const shadow = replied.status === "shadowed";
    const decision = decideThreadResolution({
      requested: reply.resolves,
      claim: claimForThread(ids, judged),
      replyPublished: shadow ? true : await readBack(),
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
  if (judged.length > 0) lines.push("", "What the host found:");
  for (const claim of judged) lines.push(`- ${statement(claim)}`);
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
  pushed = true,
): Promise<PostResult> {
  const needle = fixHeading(to.newHead, pushed);
  return postOnce(deps.kit, to.ctx, to.scope, {
    threadKey: to.threadKey,
    effectKind: FIX_POST_EFFECT,
    effectKey: to.newHead,
    head: to.newHead,
    body,
    isThisPost: (comment) => comment.body.includes(needle),
  });
}

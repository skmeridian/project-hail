/**
 * What the host does after a fix was pushed: judge the fixer's claims
 * against what it measured, post the replies and the summary, and resolve
 * only the threads whose claims held.
 */
import type { HandlerContext } from "../../core/types.js";
import type { ReviewThread, ThreadReply } from "../../forge/types.js";
import { writeModeOf } from "../../forge/writeGuard.js";
import { formatMarker } from "../../util/markers.js";
import { guardOutbound } from "../outboundGuard.js";
import {
  decideThreadResolution,
  judgeDecline,
  judgeFixClaim,
  judgeNoChange,
} from "../protocol/claims.js";
import type { CheckedFixResult } from "../protocol/parse.js";
import type { ClaimJudgement, FixClaimCheck, NoChangeGround } from "../types.js";
import type { Scope } from "./common.js";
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
 * and never refuted.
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

/** How long of the fixer's own reason is quoted. The notice field is capped again around it. */
const REASON_CAP = 500;

const GROUND_WORDS: Readonly<Record<NoChangeGround, string>> = {
  "not-ours": "a copy taken from elsewhere or generated, so its source has to change",
  "needs-person": "it needs something only a person can supply or approve",
  "repo-rule": "the repository's written rules forbid the change",
  "not-a-problem": "the finding is wrong",
};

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

/**
 * One sentence for an accepted no-change: the finding, the ground in plain
 * words, the source file, and the fixer's reason. The reason is untrusted
 * and is capped. The sentence is also what a notice quotes.
 */
export function noChangeSentence(
  claim: {
    readonly finding: string;
    readonly ground: NoChangeGround;
    readonly source: string;
    readonly because: string;
  },
  commandTags: readonly string[],
): string {
  const because = guardOutbound(claim.because.replace(/\s+/gu, " ").trim(), {
    origin: "untrusted",
    maxChars: REASON_CAP,
    commandTags,
  }).text;
  const source = claim.source.replace(/\s+/gu, " ").trim();
  const tail = because === "" ? "" : ` ${because}`;
  const line =
    `${cleanId(claim.finding)} was left unchanged (${GROUND_WORDS[claim.ground]}). ` +
    `Source: ${source}.${tail}`;
  return /[.!?]$/u.test(line) ? line : `${line}.`;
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
  for (const claim of judged) lines.push(`- ${statement(claim, settings.commandTags)}`);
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

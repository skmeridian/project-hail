import type { HandlerContext, JsonObject, Outcome } from "../../core/types.js";
import { threadKeyFor } from "../../forge/types.js";
import type { Comment } from "../../forge/types.js";
import { writeModeOf } from "../../forge/writeGuard.js";
import { findMarker } from "../../util/markers.js";
import { INFORMATIONAL_NOTICES, buildNotice, noticeKey, renderNotice } from "../notices.js";
import { tagHint } from "../notices.js";
import type { Notice, NoticeKind } from "../types.js";

import { NOTICE_EFFECT, TERMINAL_NOTICE_EFFECT } from "./common.js";
import { ignore, isOutcome, ownershipLost, readPr, scopeOf } from "./common.js";
import type { Scope } from "./common.js";
import type { HandlerDeps } from "./deps.js";
import { isDone, markDone, recordShadow } from "./effect.js";
import { postOnce, readConsentOrRetry } from "./post.js";
import type { EarlierPost } from "./post.js";
import type { HandlerFactory } from "./registry.js";

/** What stopped, per notice kind. Host text; the reason and the detail say why. */
const WHAT: Readonly<Record<NoticeKind, string>> = {
  "gate-blocked": "The pull request was not merged.",
  "review-unusable": "The review of this commit did not count.",
  "fix-failed": "The review and fix loop stopped.",
  "fix-rejected": "The fixer's changes were not pushed.",
  "conflict-unresolved": "The conflict with the base branch was not resolved.",
  "external-review-stalled": "The external review did not finish.",
  "budget-warning": "A budget is close to its limit.",
  "budget-exhausted": "A budget ran out and work on this pull request stopped.",
  "limit-reached": "The loop stopped at a size limit or a loop bound.",
  "limit-parked": "The loop is parked at a limit and waits for a command.",
  "runner-unavailable": "No agent runner was available for this step.",
  "config-invalid": "The configuration for this repository cannot be used.",
  "job-failed": "A step failed and will not be retried automatically.",
  "wait-expired": "Hail stopped waiting and will not continue this pull request on its own.",
  merged: "The pull request was merged.",
  resumed: "The pause that had stopped this pull request was ended.",
};

function isNoticeKind(value: unknown): value is NoticeKind {
  return typeof value === "string" && Object.hasOwn(WHAT, value);
}

function text(payload: JsonObject, key: string): string | null {
  const value = payload[key];
  return typeof value === "string" && value !== "" ? value : null;
}

/** What a person can do. At a limit the reason says it: a plain retry would only reach the limit again. */
function actionsFor(kind: NoticeKind, retry: string): readonly string[] {
  if (INFORMATIONAL_NOTICES.includes(kind)) return [];
  if (kind === "limit-reached" || kind === "limit-parked") {
    return ["Take one of the steps named in the reason above."];
  }
  return [`Comment ${retry} to try again at this commit, or push a new commit.`];
}

/** Why a failed job stopped: its stored outcome, read from the job row, never from the notice job's payload. */
async function failureDetail(deps: HandlerDeps, payload: JsonObject): Promise<string> {
  const kind = text(payload, "failedKind") ?? "a step";
  const id = text(payload, "failedJobId");
  const failed = id === null ? null : await deps.jobs.get(id);
  const summary = failed?.outcome?.summary ?? text(payload, "errorClass");
  return summary === null || summary === undefined
    ? `The job ${kind} failed.`
    : `The job ${kind} failed: ${summary}`;
}

/**
 * Builds the notice a `run.notice` job asks for, or null when the payload
 * names no known notice kind or no valid reason code.
 */
export async function noticeFor(
  deps: HandlerDeps,
  scope: Scope,
  threadKey: string,
  payload: JsonObject,
  head: string,
): Promise<Notice | null> {
  const kind = payload["notice"];
  const reason = text(payload, "reason");
  const step = text(payload, "failedKind");
  if (!isNoticeKind(kind) || reason === null) return null;
  const why =
    kind === "job-failed" && text(payload, "detail") === null
      ? await failureDetail(deps, payload)
      : (text(payload, "detail") ?? "No further detail was recorded.");
  try {
    return buildNotice({
      kind,
      threadKey,
      head,
      reason,
      ...(step === null ? {} : { step }),
      what: WHAT[kind],
      why,
      actions: actionsFor(kind, tagHint(scope.settings.tags.retry)),
    });
  } catch {
    return null;
  }
}

/**
 * The notice as versions before the step was part of the key posted it: one
 * for every step that failed for this reason at this head.
 *
 * Invariant: it stands for `notice` when its text names the same failed step,
 * or names none. A ledger row whose comment is gone (somebody deleted it)
 * stands too: which step it was about can no longer be told, and a notice a
 * person removed is not posted again.
 */
function withoutStep(notice: Notice, body: string, namespace: string | null): EarlierPost {
  const heading = body.split("\n", 1)[0];
  const old = { kind: notice.kind, reason: notice.reason, head: notice.head };
  return {
    effectKey: noticeKey(old),
    stands: (own, confirmed) => {
      const posted = own.filter((text) => {
        if (namespace === null) return text.split(/\r?\n/u, 1)[0] === heading;
        const fields = findMarker(text, namespace, "notice")?.fields;
        return fields !== undefined && isAbout(fields, old);
      });
      if (posted.length === 0) return confirmed;
      return posted.some((text) => {
        const named = /The job ([a-z][a-z0-9.-]*) failed/u.exec(text)?.[1];
        return named === undefined || named === notice.step;
      });
    },
  };
}

/** Whether marker fields name exactly this notice. A marker with a step never names one without. */
function isAbout(
  fields: Readonly<Record<string, string>>,
  notice: Pick<Notice, "kind" | "reason" | "head" | "step">,
): boolean {
  return (
    fields["kind"] === notice.kind &&
    fields["reason"] === notice.reason &&
    fields["head"] === notice.head &&
    fields["step"] === notice.step
  );
}

function invalid(ctx: HandlerContext): Outcome {
  ctx.log.event("notice.invalid");
  return {
    kind: "failed",
    summary: "the notice job names no valid notice",
    reason: "invalid-notice",
  };
}

/**
 * Posts the one notice of a stop (`run.notice`).
 *
 * Invariants:
 * - Exactly one notice per `(kind, reason, head)`, and per failed step for a
 *   failed job: the effect ledger holds the key, so a duplicated, retried or
 *   re-enqueued job posts nothing more.
 * - A post whose outcome is unknown is settled by reading the comments back
 *   for the notice's marker in a comment written by the bot's own account
 *   id; where the forge keeps no hidden markers, for the exact text.
 * - A repository that is lost before the post goes out puts the job back in
 *   the queue; its owner then posts the notice, still only once.
 * - Consent is re-read immediately before posting: nothing is posted on a
 *   pull request that is not opted in.
 * - Everything posted passes the outbound guard (`renderNotice`): secrets
 *   are redacted, mentions, markers and command tags are defanged, size is
 *   capped.
 * - A stop is about one head. When the pull request has moved on, the
 *   notice is void and is not posted.
 * - A stop that was posted is recorded as the thread's terminal notice at
 *   that head, which is what tells the router a human has the next move. An
 *   expired wait at such a head posts nothing more.
 * - While writes are off nothing can be posted: the stop is logged once per
 *   head and recorded as in shadow mode, so it does not count once they are on.
 */
export const noticeHandler: HandlerFactory = (deps) => async (ctx) => {
  const scope = await scopeOf(deps, ctx, "notice.skipped");
  if (isOutcome(scope)) return scope;
  const pr = await readPr(scope);
  if (pr === null) return ignore(ctx, "notice.skipped", "pr-gone", "the pull request is gone");
  const threadKey = threadKeyFor(scope.pr, deps.forges.defaultForgeId);
  const { payload } = ctx.job;
  const head = text(payload, "headSha") ?? pr.headSha;
  const notice = await noticeFor(deps, scope, threadKey, payload, head);
  if (notice === null) return invalid(ctx);
  const informational = INFORMATIONAL_NOTICES.includes(notice.kind);
  if (pr.state !== "open" && notice.kind !== "merged") {
    return ignore(ctx, "notice.skipped", "pr-closed", "the pull request is not open");
  }
  if (!informational && head !== pr.headSha) {
    return ignore(ctx, "notice.skipped", "head-moved", "the stop was at a commit the head left");
  }
  // A wait that runs out after a stop was announced at this head tells nobody anything new: the
  // human already has the next move, and one stop is one notice.
  const terminal = { threadKey, kind: TERMINAL_NOTICE_EFFECT, key: head, head };
  if (notice.kind === "wait-expired" && (await isDone(deps, scope, terminal))) {
    ctx.log.event("notice.duplicate", { notice: notice.kind, reason: notice.reason, head });
    return { kind: "done", summary: "a notice already stands at this commit", reason: "already" };
  }

  if (writeModeOf(scope.host, scope.repo) === "off") {
    // Nothing can be posted. The stop is recorded, flagged, so it is told once and stands only until writes are on.
    if (!(await readConsentOrRetry(deps, scope.pr)).granted) {
      return ignore(ctx, "notice.skipped", "no-consent", "the pull request is not opted in");
    }
    if (!(await isDone(deps, scope, terminal))) {
      ctx.log.event("notice.withheld", { notice: notice.kind, reason: notice.reason, head });
      // Flagged whatever the mode is by now: nobody was told.
      await recordShadow(deps, terminal, { kind: notice.kind, reason: notice.reason });
    }
    return { kind: "done", summary: "writes are off: the notice was logged", reason: "writes-off" };
  }

  const namespace = scope.settings.markerNamespace;
  const body = renderNotice(notice, {
    commandTags: Object.values(scope.settings.tags),
    markerNamespace: namespace,
  });
  const normal = (value: string): string => value.replace(/\r\n/gu, "\n").trim();
  const isThisPost = (comment: Comment): boolean => {
    if (namespace === null) return normal(comment.body) === normal(body);
    const fields = findMarker(comment.body, namespace, "notice")?.fields;
    return fields !== undefined && isAbout(fields, notice);
  };
  const result = await postOnce(deps, ctx, scope, {
    threadKey,
    effectKind: NOTICE_EFFECT,
    effectKey: noticeKey(notice),
    head,
    body,
    isThisPost,
    ...(notice.step === undefined ? {} : { earlier: withoutStep(notice, body, namespace) }),
  });
  // Ended here, the stop would never be announced: whoever owns the repository now posts it.
  if (result === "not-owned") throw ownershipLost();
  if (result === "no-consent") {
    return ignore(ctx, "notice.skipped", result, "nothing may be posted on this pull request now");
  }
  if (!informational) {
    // The same transition in shadow and live: a stop was announced at this head, so a human
    // has the next move. In shadow the row is flagged and nothing was posted.
    await markDone(deps, scope, terminal, { kind: notice.kind, reason: notice.reason });
  }
  if (result === "shadowed") {
    ctx.log.event("notice.shadowed", { notice: notice.kind, reason: notice.reason, head });
    return {
      kind: "done",
      summary: "shadow mode: the notice was logged, not posted",
      reason: result,
    };
  }
  if (result === "posted") deps.metrics.inc("hail_notices_total", { kind: notice.kind });
  ctx.log.event(result === "posted" ? "notice.posted" : "notice.duplicate", {
    notice: notice.kind,
    reason: notice.reason,
    head,
  });
  return {
    kind: "done",
    summary:
      result === "posted" ? `posted the ${notice.kind} notice` : "the notice was already posted",
    reason: result,
  };
};

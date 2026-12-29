import { KILL_SWITCH_UNREAD } from "../../core/killSwitch.js";
import { LeaseLostError, TransientError, isLeaseNotHeld } from "../../core/types.js";
import type { HandlerContext, JsonObject, NewJob, Outcome } from "../../core/types.js";
import { threadKeyFor } from "../../forge/types.js";
import { writeModeOf } from "../../forge/writeGuard.js";
import {
  HOLD_REMINDER,
  INFORMATIONAL_NOTICES,
  buildNotice,
  noticeKey,
  usualActions,
} from "../notices.js";
import { endsUpdates } from "../ordering/turn.js";
import type { Notice, NoticeKind } from "../types.js";

import { NOTICE_EFFECT, TERMINAL_NOTICE_EFFECT, UPDATE_ENDED_EFFECT } from "./common.js";
import { consentBlockers, ignore, isOutcome, ownershipLost, readPr, scopeOf } from "./common.js";
import type { Scope } from "./common.js";
import { storedNames } from "./decisionCut.js";
import type { HandlerDeps } from "./deps.js";
import { describeEffect, isDone, markDone, recordShadow, standingRow } from "./effect.js";
import { gateDepsOf } from "./gateFacts.js";
import { remindOfHold } from "./holdReminder.js";
import { holdsInForce } from "./holds.js";
import { leaveLine } from "./mergeTurn.js";
import { readConsentOrRetry } from "./post.js";
import { postNotice } from "./postNotice.js";
import type { HandlerFactory } from "./registry.js";
import { withPossibleRetry } from "./retryAdvice.js";
import { recordStop } from "./shadowDecision.js";

/** How often a stop is tried again only because its row in the list of shadow decisions could not be written. */
const RECORD_TRIES = 3;

/** What stopped, per notice kind, for a job that does not say it. Host text; the reason and the detail say why. */
const WHAT: Readonly<Record<NoticeKind, string>> = {
  "gate-blocked": "The pull request was not merged.",
  "review-unusable": "The review of this commit did not count.",
  "fix-failed": "The review and fix loop stopped.",
  "fix-rejected": "The fixer's changes were not pushed.",
  "conflict-unresolved": "The conflict with the base branch was not resolved.",
  "external-review-stalled": "The external review did not finish.",
  "budget-warning": "A budget is close to its limit.",
  "budget-exhausted": "A budget ran out and work on this pull request stopped.",
  "limit-warning": "The change is over a size limit that is set to warn. The loop continues.",
  "limit-reached": "The loop stopped at a size limit or a loop bound.",
  "limit-parked": "The loop is parked at a limit and waits for a command.",
  "runner-unavailable": "No agent runner was available for this step.",
  "runner-paused": "The agents for the next step are paused.",
  "approval-needed": "The pull request waits for the approval of a person.",
  "config-invalid": "The configuration for this repository cannot be used.",
  "job-failed": "A step failed and will not be retried automatically.",
  "wait-expired": "Hail stopped waiting and will not continue this pull request on its own.",
  "work-lost":
    "Hail lost its work on this pull request twice and does not start it again by itself.",
  merged: "The pull request was merged.",
  resumed: "The pause that had stopped this pull request was ended.",
  "step-waiting": "The next step of this pull request has not started.",
};

function isNoticeKind(value: unknown): value is NoticeKind {
  return typeof value === "string" && Object.hasOwn(WHAT, value);
}

function text(payload: JsonObject, key: string): string | null {
  const value = payload[key];
  return typeof value === "string" && value !== "" ? value : null;
}

/** Most actions one notice lists. With the cap per line it keeps the comment within what a code host accepts. */
const MAX_ACTIONS = 20;

/** What the stop itself says a person can do; empty when the job says nothing usable. */
function ownActions(payload: JsonObject): readonly string[] {
  const { actions } = payload;
  if (!Array.isArray(actions)) return [];
  const listed: readonly unknown[] = actions;
  return listed
    .filter((action): action is string => typeof action === "string" && action.trim() !== "")
    .slice(0, MAX_ACTIONS);
}

const SWITCH_UNREAD =
  "Hail could not read whether an operator stopped all merging, so it did not merge. It tried several times. The answer is in Hail's own database: an operator can check it with `hail kill-switch status`.";

/** Why a failed job stopped: its stored outcome, read from the job row, never from the notice job's payload. */
async function failureDetail(deps: HandlerDeps, payload: JsonObject): Promise<string> {
  if (payload["reason"] === KILL_SWITCH_UNREAD) return SWITCH_UNREAD;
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
 * names no known notice kind or no valid reason code. What stopped and what a
 * person can do are the stop's own words where the job carries them. A failed
 * job, an expired wait and a job of an earlier version carry none.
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
  const own = ownActions(payload);
  const distinguish = text(payload, "distinguish");
  const epochRaw = payload["epoch"];
  const epoch =
    typeof epochRaw === "number" && Number.isInteger(epochRaw) && epochRaw >= 0
      ? epochRaw
      : undefined;
  const named = storedNames(payload["named"])?.flatMap((item) =>
    item.print === undefined ? [] : [{ key: item.key, print: item.print }],
  );
  try {
    return {
      ...buildNotice({
        kind,
        threadKey,
        head,
        reason,
        ...(step === null ? {} : { step }),
        what: text(payload, "what") ?? WHAT[kind],
        why,
        actions: own.length > 0 ? own : usualActions(kind, scope.settings.tags.retry),
      }),
      ...(distinguish === null ? {} : { distinguish }),
      ...(named === undefined || named.length === 0 ? {} : { named }),
      ...(epoch === undefined ? {} : { epoch }),
    };
  } catch {
    return null;
  }
}

/**
 * Whether no hold stands any more, read now. The pull request is read again,
 * as the gate reads it. What cannot be read counts as a hold that stands.
 */
async function holdGone(deps: HandlerDeps, scope: Scope, threadKey: string): Promise<boolean> {
  try {
    const fresh = await readPr(scope);
    if (fresh === null) return false;
    const holds = await holdsInForce(deps, scope, threadKey, fresh);
    return holds.byCommand.length + holds.inBody.length === 0;
  } catch (error) {
    if (isLeaseNotHeld(error)) throw error;
    return false;
  }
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
 * A notice that was really posted records the findings its text named.
 * A finding only counted is not among them. A retry keeps the epoch already stored.
 * A shadow row is not a posted notice, so this is not called for one.
 */
async function rememberNamed(deps: HandlerDeps, scope: Scope, notice: Notice): Promise<void> {
  const { named } = notice;
  if (named === undefined || named.length === 0) return;
  const key = {
    threadKey: notice.threadKey,
    kind: NOTICE_EFFECT,
    key: noticeKey(notice),
    head: notice.head,
  };
  const standing = await standingRow(deps, scope, key);
  const storedEpoch = standing?.detail?.["epoch"];
  const epoch =
    typeof storedEpoch === "number" && Number.isInteger(storedEpoch) && storedEpoch >= 0
      ? storedEpoch
      : (notice.epoch ?? 0);
  await describeEffect(deps, scope, key, {
    named: named.map((item) => ({
      key: item.key,
      print: {
        source: item.print.source,
        path: item.print.path,
        line: item.print.line,
        titleHash: item.print.titleHash,
      },
    })),
    epoch,
  });
}

/**
 * Posts the one notice of a stop (`run.notice`).
 *
 * Invariants:
 * - How a notice is posted at most once, on fresh consent, through the
 *   outbound guard, and whom it mentions: see `postNotice`.
 * - A repository that is lost before the post goes out puts the job back in
 *   the queue; its owner then posts the notice, still only once.
 * - It never recommends a retry that a limit would stop at once: see
 *   `withPossibleRetry`.
 * - A stop is about one head. When the pull request has moved on, the
 *   notice is void and is not posted.
 * - A stop that was posted is recorded as the thread's terminal notice at
 *   that head, which is what tells the router a human has the next move. An
 *   expired wait at such a head posts nothing more.
 * - In shadow mode every stop is recorded as what a live run would have done
 *   (`recordStop`), also by a repeated job whose first run did not get to it.
 *   A row that cannot be written never keeps the stop from standing: the job
 *   comes back a few times for it and then ends, and the log says it is lost.
 * - While writes are off nothing can be posted: the stop is logged once per
 *   head and recorded as in shadow mode, so it does not count once they are on.
 * - A notice that a hold is in force asks again immediately before the post.
 *   When none stands, nothing is posted. A read that fails counts as a hold
 *   still standing, and the post then asks for consent like every other.
 */
export const noticeHandler: HandlerFactory = (deps) => async (ctx) => {
  const scope = await scopeOf(deps, ctx, "notice.skipped");
  if (isOutcome(scope)) return scope;
  const pr = await readPr(scope);
  if (pr === null) return ignore(ctx, "notice.skipped", "pr-gone", "the pull request is gone");
  const threadKey = threadKeyFor(scope.pr, deps.forges.defaultForgeId);
  const { payload } = ctx.job;
  const head = text(payload, "headSha") ?? pr.headSha;
  if (payload["notice"] === HOLD_REMINDER) {
    return pr.state === "open"
      ? remindOfHold(deps, ctx, scope)
      : ignore(ctx, "notice.skipped", "pr-closed", "the pull request is not open");
  }
  const asked = await noticeFor(deps, scope, threadKey, payload, head);
  if (asked === null) return invalid(ctx);
  const informational = INFORMATIONAL_NOTICES.includes(asked.kind);
  if (pr.state !== "open" && asked.kind !== "merged") {
    return ignore(ctx, "notice.skipped", "pr-closed", "the pull request is not open");
  }
  if (!informational && head !== pr.headSha) {
    return ignore(ctx, "notice.skipped", "head-moved", "the stop was at a commit the head left");
  }
  const advised = await withPossibleRetry({ deps, scope, log: ctx.log }, asked, payload);
  const { notice } = advised;
  const stopped = { kind: notice.kind, reason: notice.reason, ...advised.ruledOut };
  // A wait that runs out after a stop was announced at this head tells nobody anything new: the
  // human already has the next move, and one stop is one notice.
  const terminal = { threadKey, kind: TERMINAL_NOTICE_EFFECT, key: head, head };
  if (notice.kind === "wait-expired" && (await isDone(deps, scope, terminal))) {
    const own = (await standingRow(deps, scope, terminal))?.detail;
    // This very stop may be repeated, to finish what an earlier try did not get to.
    const same = own?.["kind"] === notice.kind && own["reason"] === notice.reason;
    if (!same) {
      ctx.log.event("notice.duplicate", { notice: notice.kind, reason: notice.reason, head });
      return { kind: "done", summary: "a notice already stands at this commit", reason: "already" };
    }
  }

  if (writeModeOf(scope.host, scope.repo) === "off") {
    // Nothing can be posted. The stop is recorded, flagged, so it is told once and stands only until writes are on.
    const consent = await readConsentOrRetry(deps, scope.pr);
    if (!consent.granted) {
      return {
        ...ignore(ctx, "notice.skipped", "no-consent", "the pull request is not opted in"),
        blockers: consentBlockers(consent.reason),
      };
    }
    if (!(await isDone(deps, scope, terminal))) {
      ctx.log.event("notice.withheld", { notice: notice.kind, reason: notice.reason, head });
      // Flagged whatever the mode is by now: nobody was told.
      await recordShadow(deps, terminal, stopped);
    }
    return { kind: "done", summary: "writes are off: the notice was logged", reason: "writes-off" };
  }

  if (notice.reason === "hold" && (await holdGone(deps, scope, threadKey))) {
    return ignore(
      ctx,
      "notice.skipped",
      "hold-cleared",
      "the hold was lifted before Hail said that it was in force",
    );
  }

  const result = await postNotice(deps, ctx, scope, notice);
  // Ended here, the stop would never be announced: whoever owns the repository now posts it.
  if (result === "not-owned") throw ownershipLost();
  if (result === "no-consent") {
    return ignore(ctx, "notice.skipped", result, "nothing may be posted on this pull request now");
  }
  let followUps: NewJob[] = [];
  if (!informational) {
    // A person has the next move, so it holds nobody back in the merge line.
    followUps = await leaveLine(deps, threadKey);
    let lost = false;
    try {
      await recordStop({ deps: gateDepsOf(deps), ctx, scope, threadKey, head }, notice);
    } catch (error) {
      if (error instanceof LeaseLostError) throw error;
      lost = true;
      ctx.log.event("shadow.decision-lost", { head, reason: notice.reason });
    }
    // The same transition in shadow and live: a stop was announced at this head, so a human
    // has the next move. In shadow the row is flagged and nothing was posted.
    await markDone(deps, scope, terminal, stopped);
    if (endsUpdates(notice.kind, text(payload, "endedStep") ?? text(payload, "failedKind"))) {
      await markDone(deps, scope, { ...terminal, kind: UPDATE_ENDED_EFFECT });
    }
    if (lost && ctx.job.attempts < RECORD_TRIES) {
      throw new TransientError("the stop stands; its row in the list could not be written yet");
    }
  }
  if (result === "shadowed") {
    ctx.log.event("notice.shadowed", { notice: notice.kind, reason: notice.reason, head });
    return {
      kind: "done",
      summary: "shadow mode: the notice was logged, not posted",
      reason: result,
      followUps,
    };
  }
  if (result === "posted" || result === "already") await rememberNamed(deps, scope, notice);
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
    followUps,
  };
};

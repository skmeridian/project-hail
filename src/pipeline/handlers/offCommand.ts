import { recordDecision } from "../../authz/audit.js";
import type { OutcomeWithFollowUps } from "../../core/followUps.js";
import { TransientError, isLeaseNotHeld } from "../../core/types.js";
import type { HandlerContext, NewJob } from "../../core/types.js";
import type { Comment } from "../../forge/types.js";
import { commentOfStop, isStopOf } from "../consent/index.js";
import { tagHint } from "../notices.js";

import { accountOf, readPr } from "./common.js";
import type { Scope } from "./common.js";
import { refuse } from "./commandAct.js";
import type { HandlerDeps } from "./deps.js";
import { isDone, isShadowRow } from "./effect.js";
import { commentJob } from "./newComments.js";
import { readConsentOrRetry } from "./post.js";
import { lookAtClearNow } from "./reviewCheck.js";
import { standDown } from "./route.js";
import { UNSURE_STOP, activeStops, offSaidAt, placeStop, stopsDue } from "./stops.js";
import type { DueStop } from "./stops.js";

/** Effect kind of the one answer to an `off`. Key = the comment's id and since when it says so. */
export const OFF_ANSWER_EFFECT = "command.off-answer";
/** Effect kind: the pull request was opted in when the `off` ended that, so an answer is due. Key as for the answer. */
export const OFF_ANSWER_DUE_EFFECT = "command.off-answer-due";
/** Effect kind: no answer comes any more, because the opt-in itself was gone when the `off` was handled. Key as for the answer. */
export const OFF_ANSWER_VOID_EFFECT = "command.off-answer-void";
/** How often the answer is tried again, a minute apart, after the stop itself is done. */
const ANSWER_TRIES = 10;
const ANSWER_RETRY_MS = 60_000;

const answerKey = (commentId: string, saidAt: Date | null): string =>
  `${commentId}@${String(saidAt?.getTime() ?? 0)}`;

/** Notes that the pull request was opted in until this `off`. Call it before the thread is stood down. */
export async function noteOptedIn(
  deps: HandlerDeps,
  threadKey: string,
  commentId: string,
  saidAt: Date | null,
): Promise<void> {
  if ((await deps.optIns.get(threadKey)) === null) return;
  await deps.effects.record(threadKey, OFF_ANSWER_DUE_EFFECT, answerKey(commentId, saidAt), {});
}

/** One `off`: all that ending a pull request by it needs, so that its comment may be gone. */
export interface SaidOff {
  readonly commentId: string;
  readonly login: string;
  readonly saidAt: Date | null;
}

/** The `off` in a comment that says it. Pure. */
export const saidIn = (comment: Comment): SaidOff => ({
  ...{ commentId: comment.id, login: comment.author.login, saidAt: offSaidAt(comment) },
});

/** What is needed to end a pull request by one `off`. */
export interface OffAct {
  readonly deps: HandlerDeps;
  readonly ctx: HandlerContext;
  readonly scope: Scope;
  readonly threadKey: string;
  readonly off: SaidOff;
  /** The job that tries the answer again; without it, the one that runs. */
  readonly again?: NewJob;
}

/** Audits a stop before it is recorded. One whose author's role could not be read is no refusal. */
async function audit({ deps, ctx, scope, threadKey }: OffAct, stop: DueStop): Promise<void> {
  const actor = accountOf(stop.comment.author);
  const { repo } = scope;
  const pr = scope.pr.number;
  if (stop.decision.allowed) {
    const where = { actor, repo, pr, threadKey };
    await recordDecision({ log: ctx.log, audit: deps.audit }, stop.decision, where);
    return;
  }
  await deps.audit.append({
    ...{ actor: actor.login, actorId: actor.id, actorKind: "forge", action: "consent.off" },
    ...{ outcome: "changed", reason: stop.decision.reason, repo, pr, threadKey },
  });
}

/** The answer: it is off, by whom, and how to start again. */
function answerText({ scope, off }: OffAct, unsure: boolean): string {
  const { settings } = scope;
  const { login } = off;
  const by = /^[\w.[\]-]{1,64}$/u.test(login) ? `\`${login}\`` : "a comment";
  const again =
    settings.consent.mode === "label"
      ? `, or take the label ${tagHint(settings.consent.label)} off and set it again`
      : settings.consent.mode === "reviewer"
        ? ", or take the review request to Hail away and make it again"
        : "";
  const why = unsure ? " Hail could not read whether this account may do that, so it counts." : "";
  return `Hail is off on this pull request, stopped by ${by}.${why} It does no review, no fix and no merge here, and a new commit does not change that. To start it again at the current commit, a person who may opt pull requests in comments ${tagHint(settings.tags.on)}${again}.`;
}

/** Posts the answer when one is due. @returns the job that tries again when it could not be posted. */
async function answer(act: OffAct, unsure: boolean): Promise<NewJob[]> {
  const { deps, ctx, threadKey, off } = act;
  const key = answerKey(off.commentId, off.saidAt);
  if ((await deps.effects.get(threadKey, OFF_ANSWER_DUE_EFFECT, key)) === null) return [];
  try {
    await refuse(act, OFF_ANSWER_EFFECT, key, answerText(act, unsure), { afterOff: true });
    return [];
  } catch (error) {
    if (isLeaseNotHeld(error)) throw error;
    const tries = Number(ctx.job.payload["answerTries"] ?? 0) + 1;
    const name = error instanceof Error ? error.name : "unknown";
    ctx.log.event("command.answer.warn", { error: name, tries });
    if (tries >= ANSWER_TRIES) return [];
    const { kind, dedupeKey, payload } = act.again ?? ctx.job;
    const availableAt = new Date(ctx.clock.now().getTime() + ANSWER_RETRY_MS);
    return [
      { kind, threadKey, dedupeKey, payload: { ...payload, answerTries: tries }, availableAt },
    ];
  }
}

/** Closes an answer that is due and not given. */
async function voidAnswer({ deps, threadKey, off }: OffAct): Promise<void> {
  const key = answerKey(off.commentId, off.saidAt);
  if ((await deps.effects.get(threadKey, OFF_ANSWER_DUE_EFFECT, key)) === null) return;
  await deps.effects.record(threadKey, OFF_ANSWER_VOID_EFFECT, key, {});
}

/**
 * Puts an `off` on record before anything else. Consent reads it from then
 * on, so nothing is written after it, and it stands without its comment.
 */
export async function recordOff(act: OffAct, due: DueStop): Promise<void> {
  const { deps, threadKey } = act;
  await audit(act, due);
  await noteOptedIn(deps, threadKey, due.comment.id, due.saidAt);
  await placeStop(deps, threadKey, due);
}

/**
 * Ends the work on a pull request after `act.off` is on record, and answers
 * it. Does not read the comment.
 * `standing`: consent by command ended with it, so there may be no stop of its
 * own; `stoodDown`: the thread was stood down already.
 * Returns null when nothing ends: a later opt-in or `on` answered it.
 */
export async function endAfterOff(
  act: OffAct,
  { standing, stoodDown }: { readonly standing: boolean; readonly stoodDown: boolean },
): Promise<OutcomeWithFollowUps | null> {
  const { deps, ctx, scope, threadKey, off } = act;
  const stops = (await activeStops(deps, threadKey)).filter(({ id }) =>
    isStopOf(id, off.commentId),
  );
  if (stops.length === 0 && !standing) return null;
  const consent = await readConsentOrRetry(deps, scope.pr);
  if (consent.granted) {
    // An opt-in that is newer than the comment stands. The late record must not show as a stop.
    for (const { id } of stops) await deps.holds.lift(threadKey, id, { id: "", login: "" });
    return null;
  }
  const head = (await deps.threads.get(threadKey))?.headSha ?? null;
  const left = stoodDown ? [] : await standDown(deps, threadKey, "consent-off", head);
  const unsure = stops.some(({ reason }) => reason === UNSURE_STOP);
  const answered = consent.reason === "opted-out";
  const again = answered ? await answer(act, unsure) : [];
  // Without an opt-in nobody waits for the answer, and it must not stay due for ever.
  if (!answered) await voidAnswer(act);
  ctx.log.event("command.done", { ran: "off", follow_ups: left.length + again.length });
  const summary = "consent was withdrawn by command";
  const look = lookAtClearNow(scope.settings, threadKey, off.commentId);
  return { kind: "done", summary, reason: "consent-off", followUps: [...left, ...look, ...again] };
}

/**
 * Ends the work on a pull request whose comment says `off`, in every kind of
 * consent. `withdrawn`: consent by command ended already and the thread was
 * stood down. Returns null when the comment ends nothing: its author may not
 * stop Hail, or a later opt-in or `on` answered it.
 *
 * Invariants:
 * - The stop is on record before anything else, and consent reads it from
 *   then on. So nothing is written after it, whatever fails below.
 * - An author whose role cannot be read is asked about once more; after that
 *   the `off` counts.
 * - One answer per `off`, and only where Hail worked until then. It is the
 *   last step: a comment that cannot be posted delays no stop.
 */
export async function endByOff(
  act: OffAct,
  withdrawn: boolean,
): Promise<OutcomeWithFollowUps | null> {
  const { deps, ctx, scope, threadKey, off } = act;
  const comments = await scope.host.comments.list({ kind: "pr", ...scope.pr });
  const [due] = await stopsDue(deps, scope, threadKey, comments, off.commentId);
  if (due !== undefined) {
    if (due.unsure && ctx.job.attempts < 2) {
      throw new TransientError("the role of the account that says off cannot be read");
    }
    await recordOff(act, due);
  }
  return endAfterOff(act, { standing: withdrawn, stoodDown: withdrawn });
}

/**
 * Goes on with an `off` that is on record while its comment does not say so
 * any more, because it was deleted or edited since. Returns null when there
 * is no such record in force, or when its work is done and answered.
 */
export async function resumeOff(
  { deps, ctx, scope, threadKey }: Omit<OffAct, "off">,
  commentId: string,
  withdrawn: boolean,
): Promise<OutcomeWithFollowUps | null> {
  const off = (await recordedOffs(deps, scope, threadKey)).find(
    (recorded) => recorded.commentId === commentId,
  );
  if (off === undefined || !(await isUnfinished(deps, scope, threadKey, off))) return null;
  if ((await readPr(scope))?.state !== "open") return null;
  const act: OffAct = { deps, ctx, scope, threadKey, off };
  return endAfterOff(act, { standing: withdrawn, stoodDown: withdrawn });
}

/** What reading the recorded `off`s of a pull request needs to know about its repository. */
type OffScope = Pick<Scope, "host" | "repo" | "settings">;

/** The `off`s in force as Hail recorded them: the stops, and the consent module's own record. */
async function recordedOffs(
  deps: HandlerDeps,
  { settings }: OffScope,
  threadKey: string,
): Promise<RecordedOff[]> {
  const found = (await activeStops(deps, threadKey)).map(({ id, placedBy, saidAt }) => ({
    ...{ commentId: commentOfStop(id), login: placedBy.login, accountId: placedBy.id, saidAt },
  }));
  if (settings.consent.mode !== "command") return found;
  const { record } = await deps.commandConsent.get(threadKey);
  if (record?.state !== "off") return found;
  const { commentId, by: login, byId: accountId, at } = record;
  return [...found, { commentId, login, accountId, saidAt: new Date(at) }];
}

/**
 * Whether the work of an `off` is not done: the opt-in is still open, or the
 * answer is due and was not given. An answer that shadow mode held back is
 * not made up for later, nor one that was closed because the opt-in was gone.
 */
async function isUnfinished(
  deps: HandlerDeps,
  scope: OffScope,
  threadKey: string,
  { commentId, saidAt }: SaidOff,
): Promise<boolean> {
  if ((await deps.optIns.get(threadKey)) !== null) return true;
  const key = answerKey(commentId, saidAt);
  if ((await deps.effects.get(threadKey, OFF_ANSWER_DUE_EFFECT, key)) === null) return false;
  if ((await deps.effects.get(threadKey, OFF_ANSWER_VOID_EFFECT, key)) !== null) return false;
  if (await isDone(deps, scope, { threadKey, kind: OFF_ANSWER_EFFECT, key })) return false;
  return !isShadowRow(await deps.effects.get(threadKey, OFF_ANSWER_EFFECT, key));
}

/** An `off` on record, with the account that said it. */
export interface RecordedOff extends SaidOff {
  /** Empty when the code host named none. */
  readonly accountId: string;
}

/**
 * An `off` in force whose work was lost: its job is gone, or ended without
 * the answer. Reads the database only. For the scheduled look alone, which
 * has made sure that no job of the pull request is on its way.
 */
export async function unfinishedOff(
  deps: HandlerDeps,
  scope: OffScope,
  threadKey: string,
): Promise<RecordedOff | null> {
  for (const off of await recordedOffs(deps, scope, threadKey)) {
    if (await isUnfinished(deps, scope, threadKey, off)) return off;
  }
  return null;
}

/**
 * The job that finishes such an `off` ({@link resumeOff}): the one its comment
 * made, under the same key. It tries the answer once, not for ten minutes
 * again: the next look comes back to it.
 */
export function finishOffJob(scope: OffScope, threadKey: string, off: RecordedOff): NewJob {
  const { commentId: id, login, accountId } = off;
  const author = { login, ...(accountId === "" ? {} : { id: accountId }) };
  const { payload, ...job } = commentJob(scope, threadKey, { id, author });
  return { ...job, payload: { ...payload, answerTries: ANSWER_TRIES - 1 } };
}

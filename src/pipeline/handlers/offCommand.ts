import { recordDecision } from "../../authz/audit.js";
import type { OutcomeWithFollowUps } from "../../core/followUps.js";
import { TransientError, isLeaseNotHeld } from "../../core/types.js";
import type { HandlerContext, NewJob } from "../../core/types.js";
import type { Comment } from "../../forge/types.js";
import { isStopOf } from "../consent/index.js";
import { tagHint } from "../notices.js";

import { accountOf, readPr } from "./common.js";
import type { Scope } from "./common.js";
import { refuse } from "./commandAct.js";
import type { HandlerDeps } from "./deps.js";
import { isDone } from "./effect.js";
import { readConsentOrRetry } from "./post.js";
import { standDown } from "./route.js";
import { UNSURE_STOP, activeStops, offSaidAt, placeStop, stopsDue } from "./stops.js";
import type { DueStop } from "./stops.js";

/** Effect kind of the one answer to an `off`. Key = the comment's id and since when it says so. */
export const OFF_ANSWER_EFFECT = "command.off-answer";
/** Effect kind: the pull request was opted in when the `off` ended that, so an answer is due. Key as for the answer. */
export const OFF_ANSWER_DUE_EFFECT = "command.off-answer-due";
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
  const again = consent.reason === "opted-out" ? await answer(act, unsure) : [];
  ctx.log.event("command.done", { ran: "off", follow_ups: left.length + again.length });
  const summary = "consent was withdrawn by command";
  return { kind: "done", summary, reason: "consent-off", followUps: [...left, ...again] };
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
  const off = await recordedOff(deps, scope, threadKey, commentId);
  if (off === null) return null;
  const key = answerKey(commentId, off.saidAt);
  const due = (await deps.effects.get(threadKey, OFF_ANSWER_DUE_EFFECT, key)) !== null;
  const told = await isDone(deps, scope, { threadKey, kind: OFF_ANSWER_EFFECT, key });
  if ((await deps.optIns.get(threadKey)) === null && (told || !due)) return null;
  if ((await readPr(scope))?.state !== "open") return null;
  const act: OffAct = { deps, ctx, scope, threadKey, off };
  return endAfterOff(act, { standing: withdrawn, stoodDown: withdrawn });
}

/** The `off` of a comment as Hail recorded it: a stop in force, or the consent module's own record. */
async function recordedOff(
  deps: HandlerDeps,
  { settings }: Scope,
  threadKey: string,
  commentId: string,
): Promise<SaidOff | null> {
  const stop = (await activeStops(deps, threadKey)).find(({ id }) => isStopOf(id, commentId));
  if (stop !== undefined) return { commentId, login: stop.placedBy.login, saidAt: stop.saidAt };
  if (settings.consent.mode !== "command") return null;
  const { record } = await deps.commandConsent.get(threadKey);
  if (record?.state !== "off" || record.commentId !== commentId) return null;
  return { commentId, login: record.by, saidAt: new Date(record.at) };
}

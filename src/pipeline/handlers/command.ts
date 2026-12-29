import { recordDecision } from "../../authz/audit.js";
import {
  DENIAL_NOTICE_EFFECT,
  decideDenialNotice,
  denialNoticeKey,
} from "../../authz/denialNotice.js";
import { authorize, higherRole } from "../../authz/matrix.js";
import { checkCommandRate } from "../../authz/rateLimit.js";
import { isBotIdentity } from "../../authz/roles.js";
import type { Account, Decision, DenyReason } from "../../authz/types.js";
import type { Readable } from "../../authz/types.js";
import type { OutcomeWithFollowUps } from "../../core/followUps.js";
import { DEFAULT_RETRY_POLICY } from "../../core/retry.js";
import { AUTHOR_UNIDENTIFIED_REASON, selfEventPreflight } from "../../core/selfEvents.js";
import { neverLeft, TransientError } from "../../core/types.js";
import type { HandlerContext, NewJob, Outcome } from "../../core/types.js";
import { COMMAND_EFFECT_KIND, commandEffectKey, threadKeyFor } from "../../forge/types.js";
import type { RepoRef } from "../../forge/types.js";
import { isListedBot } from "../../util/botAccounts.js";
import { wordsAfterTag } from "../../util/tags.js";
import { refreshCommandConsent } from "../consent/index.js";
import { tagHint } from "../notices.js";

import { ACCOUNT_PREFIX } from "../gate/changeRequests.js";
import { acceptBaseLoss, repositoryWrite } from "./acceptBaseLoss.js";
import { REVIEW_CLEARED_EFFECT, findChangeRequests } from "./changeRequests.js";
import {
  accountOf,
  baseTipOf,
  consentBlockers,
  ignore,
  isOutcome,
  otherLiveJobs,
  readPr,
  scopeOf,
  TERMINAL_NOTICE_EFFECT,
} from "./common.js";
import type { Scope } from "./common.js";
import { isLoopStep } from "./carried.js";
import { countsForHead, liftHolds, refuse } from "./commandAct.js";
import type { Act } from "./commandAct.js";
import { arriveAtHead, headBefore, isAnswered, writtenAt } from "./commandTime.js";
import { recordDecisionCut } from "./decisionCut.js";
import { COMMAND_ACTIONS, commandFacts, commandsIn, judgeCommand } from "./commandRead.js";
import type { CommandName } from "./commandRead.js";
import type { HandlerDeps, OptInTime } from "./deps.js";
import { isDone, liveKeyOf, markDone } from "./effect.js";
import { askedFor } from "./fixAnswer.js";
import { FIX_STEP } from "./fixPush.js";
import { DEQUEUE_EFFECT } from "./mergeAfter.js";
import { endByOff, noteOptedIn, resumeOff, saidIn } from "./offCommand.js";
import { MERGE_EFFECT, QUEUE_FAILURE_EFFECT } from "./mergeIo.js";
import { leaveLine } from "./mergeTurn.js";
import {
  ConsentWithdrawnError,
  OffFoundError,
  readConsentOrRetry,
  requireConsent,
} from "./post.js";
import { mentionAgain } from "./postNotice.js";
import type { HandlerFactory } from "./registry.js";
import { optInFacts, planStep, standDown } from "./route.js";
import { lookAtQueueNow } from "./queueHold.js";
import { RESOLVE_ENDED_EFFECT } from "./resolveConflict.js";
import { noteRefusedOn } from "./refusedOn.js";
import { firstStage } from "./stages.js";
import { settleQueueFailure } from "./queueElsewhere.js";
import { REVIEW_STEP } from "./review.js";
import { voidStops } from "./startOver.js";
import { takeReviewAgain } from "./reviewAgain.js";
import { takeStillNeeded } from "./stillNeeded.js";
import { lookAtClearNow } from "./reviewCheck.js";
import { answerStops, stopToLift } from "./stops.js";
import { lookAfterComment, startUncarried } from "./wake.js";

/** The attempt that answers a command although its giver's role still cannot be read. */
const LAST_TRY = DEFAULT_RETRY_POLICY.maxAttempts;

/** The effect kind of a human approval for merge, bound to the head it was given at (key `<head>:<account id>`). */
export const APPROVAL_EFFECT = "approval";

/** The effect kind of the one "this stage is off" answer per command and pull request. */
export const STAGE_OFF_EFFECT = "command.stage-off";

/**
 * Write access never stands in for this account. Hail's own accounts, a bot
 * the forge or `isBotIdentity` names, an account on the bot list or in
 * `trust.bot_authors`, and an account the configuration distrusts keep the
 * answer the other commands give. A blocked account is the same: the
 * configuration already refused it a role.
 */
function keptFromWrite(
  actor: Account,
  settings: Scope["settings"],
  deps: HandlerDeps,
  repo: RepoRef,
): boolean {
  const { sources } = settings.authz;
  const own =
    actor.id !== "" &&
    (deps.self(repo.forgeId).accountIds.includes(actor.id) ||
      settings.consentContext.selfAccountIds.includes(actor.id));
  if (own || isBotIdentity(actor, sources)) return true;
  if (actor.id !== "" && sources.blocked.includes(actor.id)) return true;
  if (actor.id !== "" && settings.consentContext.isListedBotAuthor?.(actor) === true) return true;
  return isListedBot(actor, deps.mergeStep.facts.bots(repo));
}

const REFUSALS: Readonly<Partial<Record<DenyReason, string>>> = {
  "role-too-low": "the account does not hold the role this command needs",
  "role-unreadable": "the account's role could not be read",
  edited: "the comment was edited after it was posted",
  "editor-unreadable": "the comment's edit history could not be read",
  "editor-not-authorized": "the comment was edited by an account that may not give this command",
  "before-opt-in": "the comment is older than this pull request's opt-in",
  "rate-limited": "too many commands were given recently",
};

/** The effect kind of the answer that a retry does not repeat a merge: key = the comment's id. */
export const MERGE_NOT_RETRIED_EFFECT = "command.merge-not-retried";

/**
 * What the merge record of the current head means for another attempt.
 * `attempted`: the call went out and its outcome is unknown, so it is never
 * sent again. `evicted`: the merge queue rejected the head, which is proof
 * that nothing was merged, so a person may ask for another try.
 */
async function mergeRecord(act: Act): Promise<"attempted" | "evicted" | null> {
  const { deps, threadKey, pr } = act;
  const key = { threadKey, kind: MERGE_EFFECT, key: pr.headSha, head: pr.headSha };
  // The live record in either mode, as the merge handler reads it: a held-back row was never a call.
  const row = await deps.effects.get(threadKey, MERGE_EFFECT, await liveKeyOf(deps, key));
  // One that never left asked nobody for anything: the next merge job takes it back.
  if (neverLeft(row)) return null;
  if (row?.state === "attempted") return "attempted";
  return row?.state === "confirmed" && row.detail?.["state"] === "evicted" ? "evicted" : null;
}

/**
 * What a command does at a head its author may not have seen: nothing is
 * voided or allowed again there, because the command was about another commit.
 * A thread that nothing carries still gets its next step. A `fresh` opt-in
 * starts at any head, as one by label does.
 */
async function carryOn(act: Act, fresh = false): Promise<NewJob[]> {
  const { deps, ctx, scope, threadKey, pr } = act;
  const head = pr.headSha;
  ctx.log.event("command.older-than-head", { head });
  await deps.waits.resume(threadKey, "command", head);
  const stop = { threadKey, kind: TERMINAL_NOTICE_EFFECT, key: head, head };
  if ((await otherLiveJobs(deps, ctx.job)).some(isLoopStep)) return [];
  if (!fresh && (await isDone(deps, scope, stop))) return [];
  await deps.threads.ensure(threadKey, scope.repo.slug, scope.pr.number, pr.ref.repo.id);
  const stage = firstStage(deps.stages(scope.repo));
  return planStep(deps, ctx, threadKey, head, stage, act.allowed, () => baseTipOf(scope, pr));
}

/**
 * Another attempt at this head, unless its merge was sent with an unknown
 * outcome, which is answered and changes nothing. Otherwise: void the notices
 * that stand at it, start its waits afresh, let the external reviewers be
 * asked again, wake what waits for a command, re-drive.
 * `endsDecision` is only the retry command: that request ends reuse of decision facts.
 */
async function tryAgain(act: Act, endsDecision = false): Promise<NewJob[]> {
  const { deps, ctx, scope, threadKey, pr } = act;
  const head = pr.headSha;
  if (endsDecision) await recordDecisionCut(deps, scope, threadKey, act.comment.id);
  if (!act.sawHead) return carryOn(act);
  const merge = await mergeRecord(act);
  if (merge === "attempted") {
    // The notice that stands is left in place: nothing changes, and the thread stays carried by it.
    const sentence = `The merge is not tried again. Hail already asked the code host to merge commit ${head.slice(0, 12)} and has not established whether it did, and it never asks twice for one commit. If the pull request is still open, merge it by hand or push a new commit.`;
    await refuse(act, MERGE_NOT_RETRIED_EFFECT, act.comment.id, sentence);
    return [];
  }
  if (merge === "evicted") {
    for (const kind of [MERGE_EFFECT, DEQUEUE_EFFECT]) {
      await deps.effects.clearHead(threadKey, kind, head);
    }
  }
  // Also recorded without a merge record: the queue threw the head out just before a stop.
  await deps.effects.clearHead(threadKey, QUEUE_FAILURE_EFFECT, head);
  await deps.effects.clearHead(threadKey, RESOLVE_ENDED_EFFECT, head);
  await voidStops(deps, threadKey, head, true);
  // Without this the brake would stop the step again before it starts. The round limits stay.
  for (const step of [REVIEW_STEP, FIX_STEP]) {
    await deps.agentStep.steps.forgive({ threadKey, headSha: head, step });
  }
  await settleQueueFailure(deps, threadKey, head);
  await deps.waits.resume(threadKey, "command", head);
  if ((await otherLiveJobs(deps, ctx.job)).some(isLoopStep)) return [];
  await deps.threads.ensure(threadKey, scope.repo.slug, scope.pr.number, pr.ref.repo.id);
  const stage = firstStage(deps.stages(scope.repo));
  return planStep(deps, ctx, threadKey, head, stage, act.allowed, () => baseTipOf(scope, pr));
}

/** The effect kind of the answer to a clear command that names no standing request: key = the comment's id. */
export const NOTHING_CLEARED_EFFECT = "command.nothing-cleared";

/** Effect kind of a clear command that found something to clear: key = the comment's id. */
const CLEAR_COMMAND_EFFECT = "command.clear-review";

/**
 * Clears the reviews the comment names, one per command line, by review id or
 * by account id, and looks at the merge again.
 *
 * Invariants:
 * - Only a request that stands now can be cleared, and nothing else: no hold.
 * - By account id, only the requests submitted before the comment was written;
 *   a later review by the same account stands on its own.
 * - A review that is cleared already is no error: the job may have died before
 *   it looked again.
 */
async function clearReviews(a: Act): Promise<NewJob[]> {
  const { deps, scope, threadKey, pr, actor, comment } = a;
  const tag = scope.settings.tags.clearReview;
  const named = new Set(wordsAfterTag(comment.body, tag));
  const { standing } = await findChangeRequests(deps, scope, threadKey);
  const found = standing.filter(
    ({ reviewId, accountId, submittedAt }) =>
      named.has(reviewId) ||
      (accountId !== null &&
        named.has(`${ACCOUNT_PREFIX}${accountId}`) &&
        Date.parse(submittedAt) < Date.parse(comment.createdAt)),
  );
  const began = { threadKey, kind: CLEAR_COMMAND_EFFECT, key: comment.id };
  if (found.length === 0 && (await isDone(deps, scope, began))) return tryAgain(a);
  for (const id of named) {
    if (found.length > 0) break;
    if (await isDone(deps, scope, { threadKey, kind: REVIEW_CLEARED_EFFECT, key: id }))
      return tryAgain(a);
  }
  if (found.length === 0) {
    const sentence = `The command ${tagHint(tag)} cleared nothing: it needs the id of a review that requests changes and still stands, or \`${ACCOUNT_PREFIX}\` and the id of an account that made one before the command. The notice about the blocked merge shows the ids.`;
    await refuse(a, NOTHING_CLEARED_EFFECT, comment.id, sentence);
    return [];
  }
  await markDone(deps, scope, began, { by: actor.id });
  for (const { reviewId, accountId } of found) {
    await deps.audit.append({
      actor: actor.login,
      actorId: actor.id,
      actorKind: "forge",
      action: "review.clear",
      outcome: "changed",
      repo: scope.repo,
      pr: scope.pr.number,
      threadKey,
      detail: { reviewId, reviewerId: accountId, commentId: comment.id, head: pr.headSha },
    });
    const row = { threadKey, kind: REVIEW_CLEARED_EFFECT, key: reviewId };
    await markDone(deps, scope, row, { by: actor.id, commentId: comment.id });
  }
  return tryAgain(a);
}

/** The commands that hold or stop the pull request. Every other one takes it up again. */
const STOPPING: readonly CommandName[] = ["hold", "off"];

/** Runs one authorised command. Returns the jobs that continue the thread. */
async function act(name: CommandName, a: Act): Promise<NewJob[]> {
  const { deps, ctx, scope, threadKey, pr, actor, comment } = a;
  const head = pr.headSha;
  const by = { id: actor.id, login: actor.login };
  const tag = tagHint(scope.settings.tags[name]);
  if (!STOPPING.includes(name)) await mentionAgain(deps, threadKey);
  switch (name) {
    case "review": {
      const stages = deps.stages(scope.repo);
      const stage = firstStage(stages);
      if (stage === "run.merge") {
        const why = "review is turned off for this repository by configuration";
        await refuse(a, STAGE_OFF_EFFECT, name, `The command ${tag} was not run: ${why}.`);
        return [];
      }
      if (stages.internal === "required") {
        const answered = await takeStillNeeded(a);
        if (answered !== null) return answered === "again" ? tryAgain(a) : [...answered];
        if (await takeReviewAgain(a)) return tryAgain(a);
      }
      await deps.threads.ensure(threadKey, scope.repo.slug, scope.pr.number, pr.ref.repo.id);
      return planStep(deps, ctx, threadKey, head, stage, a.allowed, () => baseTipOf(scope, pr));
    }
    case "fix": {
      await recordDecisionCut(deps, scope, threadKey, comment.id);
      await deps.threads.ensure(threadKey, scope.repo.slug, scope.pr.number, pr.ref.repo.id);
      const planned = await planStep(deps, ctx, threadKey, head, "run.fixer", a.allowed, () =>
        baseTipOf(scope, pr),
      );
      // Only the fixer knows whether anything is open; it answers the comment when nothing is.
      return planned.map((job) => (job.kind === "run.fixer" ? askedFor(job, comment.id) : job));
    }
    case "retry":
      return tryAgain(a, true);
    case "extend": {
      if (!(await countsForHead(a, name))) return [];
      const grant = { threadKey, head, grantedBy: by, commentId: comment.id };
      if (await deps.limitGrants.grant(grant)) {
        await deps.audit.append({
          actor: actor.login,
          actorId: actor.id,
          actorKind: "forge",
          action: "limit.extend",
          outcome: "changed",
          repo: scope.repo,
          pr: scope.pr.number,
          threadKey,
          detail: { head, commentId: comment.id },
        });
      }
      return tryAgain({ ...a, sawHead: true });
    }
    case "hold":
      // An `unhold` that was written later and handled first has lifted it.
      if (await isAnswered(deps, threadKey, "unhold", writtenAt(comment))) return [];
      await deps.holds.place(
        threadKey,
        `comment:${comment.id}`,
        "held by command",
        by,
        writtenAt(comment),
      );
      // It may sit in the merge queue already: take it out now, not at the next planned look.
      return [
        ...(await lookAtQueueNow(deps, threadKey, head)),
        ...(await leaveLine(deps, threadKey)),
        ...lookAtClearNow(scope.settings, threadKey, comment.id),
      ];
    case "unhold":
      if (!(await liftHolds(a))) return [];
      return [...(await tryAgain(a)), ...lookAtClearNow(scope.settings, threadKey, comment.id)];
    case "clearReview":
      return clearReviews(a);
    case "acceptBaseLoss":
      return acceptBaseLoss(a, tryAgain);
    case "approve": {
      if (!(await countsForHead(a, name))) return [];
      const key = `${head}:${actor.id}`;
      const approval = { threadKey, kind: APPROVAL_EFFECT, key, head };
      await markDone(deps, scope, approval, { commentId: comment.id });
      return tryAgain({ ...a, sawHead: true });
    }
    case "on": {
      // It answers every older `off`. By command, consent itself was refreshed from the comments
      // above. The loop starts only when consent now stands: `on` replaces no missing label.
      await answerStops(deps, threadKey, new Date(comment.createdAt), by);
      if (!(await deps.readConsent(scope.pr)).granted) return [];
      const fresh = (await deps.optIns.get(threadKey)) === null;
      const byId = actor.id === "" ? undefined : actor.id;
      await deps.optIns.open(threadKey, comment.createdAt, byId, true);
      ctx.log.event("consent.opted-in", { by: actor.id === "" ? "unknown" : actor.id });
      await firstHead(a);
      return [
        ...(await (a.sawHead ? tryAgain(a) : carryOn(a, fresh))),
        ...lookAtClearNow(scope.settings, threadKey, comment.id),
      ];
    }
    case "off":
      if ((await deps.readConsent(scope.pr)).granted) return [];
      return standDown(deps, threadKey, "consent-off", head);
  }
}

/**
 * The command handler (`comment` jobs).
 *
 * Invariants:
 * - The event is a hint. The comment is read from the forge by id, and its
 *   author, text and edit state are what the forge says now.
 * - `authorizeCommand` is the only judge of whether the text is a command
 *   that counts: role read now, last editor, bots, quoting, opt-in time.
 * - One comment runs its commands once however often it arrives (webhook,
 *   poll, redelivery, edit): its key is recorded in the effect ledger before
 *   anything is done, and only the job that recorded it may continue.
 * - A command is refused only on facts that were read. While the role, the
 *   consent or the opt-in cannot be read, the job is tried again; nothing
 *   runs meanwhile. The last try answers that the role could not be read.
 * - A hold is recorded on a pull request that is not opted in, too, and
 *   nothing else happens there. Otherwise it would be lost at the opt-in.
 * - An `off` ends the work in every kind of consent (`endByOff`), also when
 *   the comment was edited into it. Only a later opt-in or `on` answers it.
 * - A refused command costs nothing: no agent job, and at most one terse
 *   answer per account per pull request, never on a pull request that is not
 *   opted in. Every decision but "not a command" is audited before acting.
 * - A command counts from when its comment was written, not from when it is
 *   handled. It lifts only older holds, and it approves, raises a limit or
 *   voids a stop only at a head that was there by then (`commandTime.ts`).
 * - Commands change state through the stores (a hold lives in the hold
 *   store, not in the comment) and continue the thread through follow-up
 *   jobs stored with this job's ending.
 */
export const commandHandler: HandlerFactory = (deps) => async (ctx) => {
  const left: Left = { jobs: [], consented: null };
  const outcome: OutcomeWithFollowUps = await runComment(deps, ctx, left);
  const jobs = [...(outcome.followUps ?? []), ...left.jobs];
  if (left.consented !== null) {
    const { scope, threadKey, reopened } = left.consented;
    jobs.push(...(await startUncarried(deps, ctx, scope, { threadKey, reopened }, jobs)));
  }
  if (jobs.length === 0) return outcome;
  return { ...outcome, followUps: [...new Map(jobs.map((job) => [job.dedupeKey, job])).values()] };
};

/**
 * Records the head when none is on record yet: a command is often the first
 * thing Hail hears about a pull request. Without it, the next event would take
 * the head for a new commit, and a check event would not find the pull request.
 * A head on record stays: whether a commit is new is the router's to see.
 */
async function firstHead({ deps, scope, threadKey, pr, allowed }: Act): Promise<void> {
  const { ref } = pr;
  const thread = await deps.threads.ensure(threadKey, scope.repo.slug, ref.number, ref.repo.id);
  if (thread.headSha === null) await arriveAtHead(deps, scope, threadKey, null, pr, allowed);
}

/** When and by whom a pull request was opted in. */
interface OptIn extends OptInTime {
  readonly byId?: string;
  /** False when the opt-in is closed: consent stands, and nothing is on record yet. */
  readonly recorded: boolean;
}

/** The opt-in a command is judged by. Writes nothing. A failing store is tried again. */
async function optInOf(deps: HandlerDeps, scope: Scope, threadKey: string): Promise<OptIn> {
  try {
    const known = await deps.optIns.get(threadKey);
    if (known !== null) return { ...known, recorded: true };
    return { ...(await optInFacts(deps, scope, threadKey)), recorded: false };
  } catch {
    throw new TransientError("the opt-in of the pull request could not be read");
  }
}

/** What one comment leaves beside its own outcome. */
interface Left {
  /** What must run however the job ends, once consent is gone. */
  readonly jobs: NewJob[];
  /** Set where a command gives consent and it stands: then something has to carry the thread. */
  consented: {
    readonly scope: Scope;
    readonly threadKey: string;
    /** The opt-in was closed when the command was judged, so this one is new. */
    readonly reopened: boolean;
  } | null;
}

/** Handles one comment and fills in what it leaves. */
async function runComment(
  deps: HandlerDeps,
  ctx: HandlerContext,
  left: Left,
): Promise<OutcomeWithFollowUps> {
  const scope = await scopeOf(deps, ctx, "command.ignored");
  if (isOutcome(scope)) return scope;
  const self = selfEventPreflight(() => deps.self(scope.repo.forgeId), ["comment"])(ctx);
  if (self !== null) {
    ctx.log.event("command.ignored", { reason: self.reason });
    // The event does not say whose comment it is, so it runs no command. The code host may
    // know, and the comment may be the answer that the external review waits for.
    if (self.reason !== AUTHOR_UNIDENTIFIED_REASON) return self;
    const id = ctx.job.payload["commentId"];
    const of = { kind: "pr" as const, ...scope.pr };
    const read = typeof id === "string" ? await scope.host.comments.get(scope.repo, id, of) : null;
    if (read === null && typeof id === "string") {
      // An `off` on record needs no author any more.
      const at = threadKeyFor(scope.pr, deps.forges.defaultForgeId);
      return (await resumeOff({ deps, ctx, scope, threadKey: at }, id, false)) ?? self;
    }
    if (read === null) return self;
    return { ...self, followUps: await lookAfterComment(deps, ctx, scope, read) };
  }
  const commentId = ctx.job.payload["commentId"];
  if (typeof commentId !== "string" || commentId === "") {
    return ignore(ctx, "command.ignored", "no-comment", "the job names no comment");
  }
  const { host, settings } = scope;
  const threadKey = threadKeyFor(scope.pr, deps.forges.defaultForgeId);
  const target = { kind: "pr" as const, ...scope.pr };
  let withdrawn = false;
  if (settings.consent.mode === "command") {
    // Any comment change can give or withdraw command consent; the store is rebuilt from the forge.
    await refreshCommandConsent(
      {
        ...settings.consentContext,
        ...(settings.optInByRole === undefined ? {} : { optInByRole: settings.optInByRole }),
        policy: settings.consent,
        store: deps.commandConsent,
        listComments: (of) => host.comments.list(of),
        threadKeyOf: () => threadKey,
        log: ctx.log,
        onRefused: (id, reason) => noteRefusedOn(deps, ctx.log, threadKey, id, reason),
      },
      scope.pr,
    );
    // The consent module is the judge of `on` and `off` (who may give or withdraw consent).
    // When consent does not stand after the refresh, the thread is stood down: doing less
    // needs no further authorisation.
    if ((await readConsentOrRetry(deps, scope.pr)).granted) {
      left.consented = { scope, threadKey, reopened: false };
    } else {
      const head = (await deps.threads.get(threadKey))?.headSha ?? null;
      const { record } = await deps.commandConsent.get(threadKey);
      if (record?.state === "off") {
        await noteOptedIn(deps, threadKey, record.commentId, new Date(record.at));
      }
      left.jobs.push(...(await standDown(deps, threadKey, "consent-off", head)));
      withdrawn = true;
    }
  }
  const comment = await host.comments.get(scope.repo, commentId, target);
  if (comment === null) {
    // An `off` that is on record is ended and answered all the same.
    const ended = await resumeOff({ deps, ctx, scope, threadKey }, commentId, withdrawn);
    return ended ?? ignore(ctx, "command.ignored", "comment-gone", "the comment is gone");
  }
  // People write the tag of the description in a comment too. Both hold, in every form.
  const stopped = await stopToLift(deps, scope, threadKey, comment);
  const named = commandsIn(comment.body, settings, stopped);
  if (!named.includes("off")) {
    const ended = await resumeOff({ deps, ctx, scope, threadKey }, commentId, withdrawn);
    left.jobs.push(...(ended?.followUps ?? []));
  }
  // Whatever else it is, the comment may be the answer that an external reviewer was asked for.
  const look = async (outcome: Outcome): Promise<OutcomeWithFollowUps> => ({
    ...outcome,
    followUps: await lookAfterComment(deps, ctx, scope, comment),
  });
  if (named.length === 0) {
    return look(ignore(ctx, "command.ignored", "not-a-command", "the comment carries no command"));
  }
  const pr = await readPr(scope);
  if (pr?.state !== "open") {
    return ignore(ctx, "command.ignored", "pr-closed", "the pull request is not open");
  }

  // The first event after a rename may be a command. The thread takes its new key first, or
  // what it already did, this comment included, would not be found.
  if (pr.ref.repo.id !== undefined && (await deps.threads.get(threadKey)) === null) {
    await deps.threads.ensure(threadKey, scope.repo.slug, scope.pr.number, pr.ref.repo.id);
  }

  // Before the record of the comment: one that ran already may have been edited into `off`.
  if (named.includes("off")) {
    const ended = await endByOff({ deps, ctx, scope, threadKey, off: saidIn(comment) }, withdrawn);
    if (ended !== null) {
      left.consented = null;
      return ended;
    }
  }

  // Recorded BEFORE acting. A second job for the same comment finds the key and stops;
  // a retry of this job finds its own id and continues.
  const key = commandEffectKey(commentId);
  const mine = { jobId: ctx.job.id };
  if (!(await deps.effects.record(threadKey, COMMAND_EFFECT_KIND, key, mine))) {
    const owner = (await deps.effects.get(threadKey, COMMAND_EFFECT_KIND, key))?.detail?.["jobId"];
    if (owner !== ctx.job.id) {
      return look(ignore(ctx, "command.ignored", "duplicate-command", "the comment already ran"));
    }
  }

  const actor = accountOf(comment.author);
  const { sources } = settings.authz;
  const facts = await commandFacts(scope, comment);
  // A fact nobody could read refuses nothing yet: the job runs again, or the command would be lost.
  const { granted } = await readConsentOrRetry(deps, scope.pr);
  const optedIn = { ok: true, value: granted } as const;
  const optIn = {
    ok: true,
    value: granted ? await optInOf(deps, scope, threadKey) : null,
  } as const;
  const reopened = optIn.value?.recorded === false;
  if (left.consented !== null) left.consented = { ...left.consented, reopened };

  const allowed = (): Promise<void> => requireConsent(deps, scope.pr);
  const sawHead = await headBefore(deps, scope, threadKey, pr.headSha, comment);
  const a: Act = { deps, ctx, scope, threadKey, pr, actor, comment, allowed, sawHead };
  const followUps: NewJob[] = [];
  const ran: CommandName[] = [];
  for (const name of named) {
    const action = COMMAND_ACTIONS[name];
    let decision: Decision = judgeCommand(name, comment, facts, optIn, settings);
    let denialWhy: string | undefined;
    // Write access is read now, and only for this command, before the rate
    // limit, so every command it lets through is counted. It stands for the
    // role `contributor` and nothing more: the matrix decides after that. It
    // never lifts a bot. A role that cannot be read is not asked.
    if (name === "acceptBaseLoss" && !keptFromWrite(actor, settings, deps, scope.repo)) {
      const low = !decision.allowed && decision.reason === "role-too-low";
      if (decision.allowed || low) {
        const write = await repositoryWrite(scope, actor);
        if (write === "yes") {
          decision = authorize(
            action,
            higherRole(decision.role, "contributor"),
            settings.authz.matrix,
          );
        } else if (write === "no") {
          decision = { allowed: false, action, role: decision.role, reason: "role-too-low" };
          denialWhy = "the account does not have write access to the repository";
        } else if (write === "unread") {
          decision = { allowed: false, action, role: decision.role, reason: "role-unreadable" };
          denialWhy = "the account's permission on the repository could not be read";
        }
      }
    }
    if (decision.allowed) {
      const subject = {
        forgeId: scope.repo.forgeId,
        accountId: actor.id,
        threadKey,
        commentId,
        action: name,
      };
      const rate = await checkCommandRate(
        deps.commandSpend,
        deps.clock.now(),
        subject,
        settings.rateLimits,
      );
      // A hold counts against the rate, and is never refused for it: the next look would find it.
      // An `off` that ends something ran above and is not counted at all.
      if (!rate.allowed && name !== "hold") {
        decision = { allowed: false, action, role: decision.role, reason: rate.reason };
      }
    }
    if (!decision.allowed && ctx.job.attempts < LAST_TRY) {
      const unread =
        decision.reason === "role-unreadable" ||
        decision.reason === "rate-unreadable" ||
        // Without facts the forge does not say who edited: reading again would not help.
        (decision.reason === "editor-unreadable" && facts.editorFacts !== null);
      if (unread) throw new TransientError(`the command cannot be judged (${decision.reason})`);
    }
    // Audited before acting: a command that cannot be audited does not run.
    await recordDecision({ log: ctx.log, audit: deps.audit }, decision, {
      actor,
      repo: scope.repo,
      pr: scope.pr.number,
      threadKey,
    });
    if (!decision.allowed) {
      if (name === "on") {
        await noteRefusedOn(deps, ctx.log, threadKey, commentId, decision.reason);
      }
      const noticeKey = denialNoticeKey(actor);
      let alreadyNoticed: Readable<boolean>;
      try {
        const seen =
          noticeKey === null ||
          (await isDone(deps, scope, { threadKey, kind: DENIAL_NOTICE_EFFECT, key: noticeKey }));
        alreadyNoticed = { ok: true, value: seen };
      } catch {
        alreadyNoticed = { ok: false, why: "unreadable" };
      }
      const ownAccount =
        actor.id !== "" && deps.self(scope.repo.forgeId).accountIds.includes(actor.id);
      const notice = decideDenialNotice({
        reason: decision.reason,
        mode: settings.denialNotice,
        actorIsBot: isBotIdentity(actor, sources) || ownAccount,
        optedIn,
        alreadyNoticed,
      });
      if (notice.post && noticeKey !== null) {
        const why = denialWhy ?? REFUSALS[decision.reason] ?? "it was not authorised";
        const sentence = `The command ${tagHint(settings.tags[name])} was not run: ${why}.`;
        await refuse(a, DENIAL_NOTICE_EFFECT, noticeKey, sentence);
      }
      continue;
    }
    try {
      // Consent is re-read immediately before the command changes anything. `on` and `off`
      // are the commands that decide consent and read it themselves. A hold is only written
      // down: a later opt-in must find it.
      if (name !== "on" && name !== "off" && name !== "hold") {
        await allowed();
        // Only now, because this command may plan a step. Whatever plans none leaves the opt-in
        // closed, so that the router still sees that it is new.
        if (reopened) {
          const { at, byId, stated } = optIn.value;
          await deps.optIns.open(threadKey, at, byId, stated);
        }
        await firstHead(a);
      }
      followUps.push(...(await act(name, a)));
    } catch (error) {
      if (error instanceof OffFoundError) throw error;
      if (!(error instanceof ConsentWithdrawnError)) throw error;
      // Withdrawn while this job ran: nothing more is done and nothing is enqueued.
      left.consented = null;
      left.jobs.push(...(await standDown(deps, threadKey, "no-consent", pr.headSha)));
      return {
        ...ignore(ctx, "command.ignored", "no-consent", "the pull request is not opted in"),
        blockers: consentBlockers(error.consent.reason),
      };
    }
    ran.push(name);
    if (name === "off") break;
  }

  // One job per kind: a comment that says both "retry" and "review" re-drives once.
  const unique = [...new Map(followUps.map((job) => [job.dedupeKey, job])).values()];
  ctx.log.event("command.done", {
    ran: ran.join(","),
    named: named.join(","),
    follow_ups: unique.length,
  });
  if (ran.length === 0) {
    return look({ kind: "ignored", summary: `refused: ${named.join(", ")}`, reason: "denied" });
  }
  return { kind: "done", summary: `ran: ${ran.join(", ")}`, followUps: unique };
}

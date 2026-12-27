/**
 * Pieces the review and fix handlers share: how a stop becomes exactly one
 * notice job, where a thread goes next under the stage policy, and what the
 * loop governor is asked.
 */
import type { OutcomeWithFollowUps } from "../../core/followUps.js";
import type { BudgetStatus, HandlerContext, Logger, VerdictRecord } from "../../core/types.js";
import type { PullRequest } from "../../forge/types.js";
import { writeModeOf } from "../../forge/writeGuard.js";
import type { FailureVerdict } from "../../runners/types.js";
import type { ConsentDecision } from "../consent/types.js";
import { limitNoticeKind } from "../limits/verdict.js";
import { LIMIT_ACTION, buildNotice, usualActions } from "../notices.js";
import type { NoticeContext } from "../notices.js";
import type { Notice, NoticeKind } from "../types.js";
import type { TicketRefusal } from "./agentTurn.js";
import type { ReadingRefusal } from "./ports.js";
import { consentBlockers, isOutcome, scopeOf, stopJob } from "./common.js";
import type { Scope } from "./common.js";
export { ownershipLost } from "./common.js";
import type { ConflictTry, LoopQuestion, RepeatedConflict } from "./deps.js";
import { describeHolds, holdsInForce } from "./holds.js";
import type { HoldDeps } from "./holds.js";
import type { AgentStepDeps, AgentStepSettings, ReviewStagePolicy } from "./ports.js";
import { readConsentOrRetry, stopIfOff } from "./post.js";
import { INTERNAL_SOURCE } from "./reviewAtHead.js";
import { countsOnBase } from "./reviewedBase.js";
import type { PresentBase } from "./reviewedBase.js";
import { firstStage, stageAfter } from "./stages.js";
import type { FirstStep } from "./stages.js";

export { INTERNAL_SOURCE };

/**
 * The category of a finding about the size of the change. The host computes
 * such findings from the diff. A fixer cannot make a pull request smaller,
 * so a size finding is advice to a human and is never handed to the fixer.
 */
export const SIZE_CATEGORY = "size";

/** True for a finding the fixer must never be asked to act on. */
export function isSizeFinding(finding: { readonly category?: string }): boolean {
  return finding.category?.trim().toLowerCase() === SIZE_CATEGORY;
}

/** The category of the finding that the base branch already does what the change is for. */
export const SUPERSEDED_CATEGORY = "superseded";

/** True for a finding that only a person can settle. While one blocks, no fixer works on the change at all. */
export function isSuperseded(finding: { readonly category?: string }): boolean {
  return finding.category?.trim().toLowerCase() === SUPERSEDED_CATEGORY;
}

/**
 * The stage that follows a step under the stage policy: after a fix the
 * first enabled stage, after the internal review the first enabled stage
 * behind it. A stage that is `off` is never routed to, and the gate is
 * always there.
 */
export function nextStageKind(after: "fix" | "internal", stages: ReviewStagePolicy): FirstStep {
  if (after === "fix") return firstStage(stages);
  return stageAfter("run.internal-review", stages) ?? "run.merge";
}

/**
 * The outcome of a stop: the step ended without doing its work and a human
 * is told once. The outcome is `done`, not `failed`, because the worker adds
 * its own generic notice to a failed job and drops the follow-ups; a stop
 * carries its one specific notice job itself.
 */
export function stopWith(notice: Notice, summary: string): OutcomeWithFollowUps {
  return {
    kind: "done",
    reason: notice.reason,
    summary,
    blockers: [{ id: notice.reason, detail: notice.why }],
    followUps: [stopJob(notice)],
  };
}

/** The reason of a stop, and what the adapter says about the failed run. Never what its program printed. */
export function withAdvice(why: string, failure: FailureVerdict): string {
  return failure.advice === undefined ? why : `${why} ${failure.advice}`;
}

/** Builds a stop notice. What always helps for the kind follows the stop's own actions. */
export function stopNotice(
  kind: NoticeKind,
  at: NoticeContext,
  text: { readonly reason: string; readonly what: string; readonly why: string },
  extraActions: readonly string[] = [],
): Notice {
  return buildNotice({
    kind,
    threadKey: at.threadKey,
    head: at.head,
    ...text,
    actions: [...extraActions, ...usualActions(kind, at.retryTag)],
  });
}

/** Reason of the stop at a fix step that this version may run in shadow mode only. */
const FIX_LIVE_UNSUPPORTED = "fix-live-unsupported";

/** The stop of a fix step in a repository where Hail may write. */
export function fixLiveNotice(at: { readonly threadKey: string; readonly head: string }): Notice {
  return buildNotice({
    ...{ kind: "config-invalid", ...at, reason: FIX_LIVE_UNSUPPORTED },
    what: "The findings were not fixed.",
    why: "This version of Hail runs its fixer in shadow mode only, and this repository is live.",
    actions: [
      "Fix the open findings yourself and push.",
      "Or ask an operator to set the repository to shadow mode, or to configure it without a fixer.",
    ],
  });
}

/**
 * The outcome for absent consent. Fail closed: nothing is posted, pushed or
 * queued. The consent reason is stored as the `consent` blocker detail; the
 * job's own reason stays `no-consent`. (An unreadable consent never gets
 * here: `readConsentOrRetry` throws for it, so the job comes back instead of
 * being dropped.)
 */
export function withoutConsent(decision: ConsentDecision): OutcomeWithFollowUps {
  return {
    kind: "ignored",
    reason: "no-consent",
    summary: `consent is absent (${decision.reason}); nothing was done`,
    blockers: consentBlockers(decision.reason),
  };
}

/**
 * The stop for a pull request on hold, or null when no hold is in force. Reads
 * the hold store now and the description from `pull`, which must be fresh; ask at the start of a round and again before its push.
 *
 * Invariants: a hold store that cannot be read throws, so the job comes back
 * and nothing runs or is pushed on a guess. The notice has the kind and reason
 * of the gate's own, so one hold is told once per head, whichever step met it.
 */
export async function heldStop(
  kit: HoldDeps,
  scope: Scope,
  at: { readonly threadKey: string; readonly head: string },
  log: Pick<Logger, "event">,
  when: "start" | "push",
  pull: PullRequest,
): Promise<OutcomeWithFollowUps | null> {
  const holds = await holdsInForce(kit, scope, at.threadKey, pull);
  if (holds.byCommand.length + holds.inBody.length === 0) return null;
  log.event("fix.held", { when, head: at.head });
  const why =
    when === "start"
      ? "A hold is in force, so the fixer did not run."
      : "A hold was placed while the fixer ran, so its work was kept aside and not pushed.";
  const notice = buildNotice({
    kind: "gate-blocked",
    threadKey: at.threadKey,
    head: at.head,
    reason: "hold",
    what: "This pull request is on hold.",
    why,
    actions: describeHolds(holds, scope.settings),
  });
  return stopWith(
    notice,
    `the pull request is on hold; nothing was ${when === "start" ? "run" : "pushed"}`,
  );
}

/** What a step knows once it may start. */
export interface StepEntry {
  readonly scope: Scope;
  readonly threadKey: string;
  readonly settings: AgentStepSettings;
  /** The consent decision the step started under; read again before every outward write. */
  readonly consent: ConsentDecision;
}

/** The agent settings of the repository joined with its stages, tags and markers; null when it has none. */
export function stepSettingsOf(deps: AgentStepDeps, scope: Scope): AgentStepSettings | null {
  const own = deps.settingsFor(scope.repo);
  if (own === null) return null;
  return {
    ...own,
    stages: { ...deps.kit.stages(scope.repo), advisoryFindings: own.advisoryFindings },
    markerNamespace: scope.settings.markerNamespace,
    commandTags: Object.values(scope.settings.tags),
    retryTag: scope.settings.tags.retry,
  };
}

/**
 * The checks every agent step makes before it reads anything else, or the
 * outcome that ends the job.
 *
 * Invariant: in this order, each before any model call. The repository is
 * owned and configured (`scopeOf`); consent is granted, read fresh; writes
 * are not off (a step nobody could see the result of is not worth a model
 * call); the repository has agent settings; and no unhandled `off` stands in
 * the comments. An `off` ends the step the way a run ends. A read that fails
 * sends the job back, and the model is not called.
 */
export async function enterStep(
  deps: AgentStepDeps,
  ctx: HandlerContext,
  event: string,
): Promise<StepEntry | OutcomeWithFollowUps> {
  const scope = await scopeOf(deps.kit, ctx, event);
  if (isOutcome(scope)) return scope;
  const consent = await readConsentOrRetry(deps.kit, scope.pr);
  if (!consent.granted) return withoutConsent(consent);
  const ignored = (reason: string, summary: string): OutcomeWithFollowUps => {
    ctx.log.event(event, { reason });
    return { kind: "ignored", reason, summary };
  };
  if (writeModeOf(scope.host, scope.repo) === "off") {
    return ignored("writes-off", "writes are off for this repository");
  }
  const settings = stepSettingsOf(deps, scope);
  if (settings === null) {
    return ignored("repo-not-configured", "the repository has no agent settings");
  }
  await stopIfOff(deps.kit, ctx, scope, ctx.job.threadKey);
  return { scope, threadKey: ctx.job.threadKey, settings, consent };
}

/** The governor's answer to a handler: the stop to return, or what the round may use. */
export type GovernedRound =
  | { readonly stopped: OutcomeWithFollowUps }
  | {
      readonly stopped: null;
      /** Before a fix: the lines it may change, added plus removed. Null when the governor named none. */
      readonly lineAllowance: number | null;
      /** Before a push: the size of the pull request before the first fix. Null when it is not known. */
      readonly sizeBefore: number | null;
      /** Before a conflict goes to an agent: the number of the try. Null when the governor gave none. */
      readonly conflictTry: ConflictTry | null;
      /** The files that conflicted before in this pull request. */
      readonly repeated: readonly RepeatedConflict[];
    };

/**
 * Asks the loop governor whether a round may run, and turns a refusal into
 * the stop it is: one notice, and for a park a wait that expires, so a
 * parked thread is never silently stuck.
 *
 * Invariant: the handlers hold no loop limit of their own. The governor is
 * asked before every review and every fix round, and a governor that throws
 * stops the job (the error propagates) rather than letting the round run. It
 * is asked with a {@link LoopQuestion}: no counter is passed from here.
 *
 * @param because a sentence on what made the round necessary, for the notice
 */
export async function governRound(
  deps: AgentStepDeps,
  question: LoopQuestion,
  log: Pick<Logger, "event">,
  because = "",
): Promise<GovernedRound> {
  const { threadKey, headSha, step } = question;
  const decision = await deps.kit.loopGovernor(question);
  if (decision.action === "continue") {
    const { lineAllowance = null, sizeBefore = null } = decision;
    const { conflictTry = null, repeated = [] } = decision;
    return { stopped: null, lineAllowance, sizeBefore, conflictTry, repeated };
  }
  const parked = decision.action === "park";
  const notice = buildNotice({
    kind: limitNoticeKind(decision.action),
    threadKey,
    head: headSha,
    reason: decision.reason,
    what: parked ? "The review and fix loop was parked." : "The review and fix loop was stopped.",
    why: because === "" ? decision.detail : `${because} ${decision.detail}`,
    actions: [
      LIMIT_ACTION,
      "Decide the open findings yourself, or split the change into smaller pull requests.",
    ],
  });
  if (decision.action === "park") {
    await deps.kit.waits.wait(
      threadKey,
      headSha,
      decision.reason,
      ["command", "push"],
      decision.until,
      { onExpiry: "notice" },
    );
  }
  log.event(parked ? "loop.parked" : "loop.stopped", {
    step,
    reason: decision.reason,
    head: headSha,
  });
  const summary = `the loop governor ${parked ? "parked" : "stopped"} the ${step} round`;
  return { stopped: stopWith(notice, summary) };
}

/** The internal reviewer's records at one head that count on its base now, newest last. */
export function internalAt(
  history: readonly VerdictRecord[],
  headSha: string,
  present: PresentBase,
): readonly VerdictRecord[] {
  return history.filter(
    (record) =>
      record.source === INTERNAL_SOURCE &&
      record.headSha === headSha &&
      countsOnBase(record, present),
  );
}

/** Why a budget has no room for a run, and what a person can do. Names and numbers only. */
function budgetRefusal({ limit, used, projected }: BudgetStatus): {
  readonly why: string;
  readonly actions: string[];
} {
  const budget = `${limit.scope} budget in ${limit.unit}`;
  const number = (value: number): string => String(Number(value.toFixed(2)));
  const [all, spent] = [number(limit.limit), number(used)];
  if (used <= 0 && limit.window.kind !== "per_run") {
    const why = `One run needs more than the whole ${budget} (${all}), so waiting does not help.`;
    return { why, actions: ["Raise the budget."] };
  }
  const wait = "Raise the budget, or wait for its window to roll over.";
  if (used >= limit.limit || projected === undefined) {
    return { why: `The ${budget} is used up (${spent} of ${all}).`, actions: [wait] };
  }
  const shared = limit.scope !== "thread" && limit.scope !== "run";
  return {
    why:
      `The ${budget} is not used up (${spent} of ${all}), but this run is expected to add ${number(projected - used)}, which is more than is left.` +
      (shared ? " Only this pull request stops; smaller runs go on." : ""),
    actions: [
      wait,
      ...(limit.unit === "tokens"
        ? [
            "Or lower `review.max_diff_size`: a run is expected to need as much as the largest diff it may get.",
          ]
        : []),
    ],
  };
}

/** Reason of the stop before an agent that may read outside its checkout. */
export const READS_OUTSIDE = "agent-reads-outside";

const AGENT_READS = "The agent for this step may be able to read files outside its checkout";

/** What the pull request is told. What was found on the machine is only in the log of the start. */
const READING_REFUSED: Readonly<Record<ReadingRefusal, string>> = {
  public: `${AGENT_READS}, and this repository is public, or Hail could not read whether it is.`,
  "not-accepted": `${AGENT_READS}, and the configuration of this repository does not accept that.`,
  "sign-ins": `${AGENT_READS}, and the machine it would run on is not set up for that.`,
};

/** The reason code of a refusal, as its stop carries it. */
export function refusalReason({ kind }: TicketRefusal): string {
  if (kind === "halt") return "no-usable-runner";
  return kind === "reads-outside" ? READS_OUTSIDE : "budget-exhausted";
}

/** The stop for a run that may not start: no usable runner, an agent that may read too much, or a budget that would be exceeded. */
export function refusalStop(refusal: TicketRefusal, at: NoticeContext): OutcomeWithFollowUps {
  if (refusal.kind === "halt") {
    const notice = stopNotice("runner-unavailable", at, {
      reason: "no-usable-runner",
      what: "No agent could be started for this step.",
      why: refusal.reason,
    });
    return stopWith(notice, "no configured runner can take the role");
  }
  if (refusal.kind === "reads-outside") {
    const notice = stopNotice(
      "config-invalid",
      at,
      {
        reason: READS_OUTSIDE,
        what: "No agent was started for this step.",
        why: READING_REFUSED[refusal.refusal],
      },
      ["Ask an operator of Hail to give this step an agent that stays inside its checkout."],
    );
    return stopWith(notice, "the agent may read files outside its checkout; nothing was run");
  }
  const { why, actions } = budgetRefusal(refusal.status);
  const what = "The step was not run: a budget would be exceeded.";
  const said = { reason: "budget-exhausted", what, why };
  const notice = stopNotice("budget-exhausted", at, said, actions);
  return stopWith(notice, "a budget would be exceeded; nothing was run");
}

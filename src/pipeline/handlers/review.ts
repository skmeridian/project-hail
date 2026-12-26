/**
 * The internal review handler (`run.internal-review`): a thin shell around
 * the pure review decisions. It reads fresh, lets rules decide before a
 * model is called, runs one accounted agent turn in a checkout, and turns
 * the posted result into a verdict bound to the commit the run started on.
 */
import type { OutcomeWithFollowUps } from "../../core/followUps.js";
import { errorText } from "../../core/retry.js";
import type { HandlerContext, VerdictRecord } from "../../core/types.js";
import type { RunResult } from "../../runners/types.js";
import { ROUND_STEPS } from "../limits/roundSteps.js";
import { aiSkippedEvent, shouldReview } from "../aiSkip.js";
import { reviewUnusableNotice } from "../notices.js";
import { parseReviewResult } from "../protocol/parse.js";
import { decideRetry } from "../stepBudget.js";
import type { RenderedPrompt } from "../prompts.js";
import type { ParsedResult, ReviewResult } from "../types.js";
import { coverageSummary, decideVerdict } from "../verdict.js";
import type { VerdictDecision } from "../verdict.js";
import { openTicket, runTurn } from "./agentTurn.js";
import type { Ticket, TicketRefusal, TurnInput } from "./agentTurn.js";
import { readPr } from "./common.js";
import type { HandlerDeps } from "./deps.js";
import { logIgnoredSpec, withIgnoredSpecNote } from "./ignoredSpec.js";
import { agentStepDeps } from "./ports.js";
import { authorsOf } from "./fixAuthor.js";
import { waitNotices } from "./pausedNotice.js";
import { finishLostRound } from "./fixRecovery.js";
import type { AgentStepDeps, BaseChanges, StepHandler, TakenName } from "./ports.js";
import { logRepoInstructions, withRepoInstructionsNote } from "./repoInstructions.js";
import { publish } from "./reviewPost.js";
import type { Scene } from "./reviewPost.js";
import {
  renderReviewPrompt,
  repairPrompt,
  storedFindings,
  storedSummary,
  verdictDetail,
} from "./reviewPrompt.js";
import {
  enterStep,
  governRound,
  INTERNAL_SOURCE,
  internalAt,
  isSuperseded,
  nextStageKind,
  refusalStop,
  stopWith,
  stopNotice,
  withAdvice,
} from "./shared.js";
import { stepJob } from "./stages.js";
import { isAnswered, isStillNeeded } from "./stillNeeded.js";
import {
  answeredBefore,
  questionId,
  settleSuperseded,
  stillNeededDetail,
  supersededBefore,
  withBaseChangeNote,
  withUnknownBaseNote,
} from "./superseded.js";
import { takenNamesFindings } from "./takenNames.js";
import { SHADOW_FLAG } from "./effect.js";
import { UNPUSHED_SOURCE } from "./reviewAtHead.js";
import { baseDetail, baseLeft, presentBase } from "./reviewedBase.js";
import { readReviewedBase, reviewedBaseOf } from "./reviewedBase.js";
import { leftBehind, openSubject, stillUnpushed, unpushedCommitOf } from "./reviewSubject.js";
import { afterShadowReview, toShadowGate, unpushedReviewJob } from "./shadowLoop.js";
import type { ReviewSubject } from "./reviewSubject.js";
import { watchRuns } from "./runWatch.js";

/** The step name under which unusable review results are counted per head. */
export const REVIEW_STEP = "review";

const REVIEW_KIND = "run.internal-review";

/**
 * Opens the checkout and reads from it what the base did to the same files.
 * `baseChanges` is null when there is nothing to ask: no such file, or an
 * earlier review among `history` or a person has answered the same.
 * `baseUnknown` when git cannot tell: then nothing is asked either, and the
 * review has to say so.
 */
async function openMaterial(
  deps: AgentStepDeps,
  { ctx, scope, threadKey, settings }: Scene,
  subject: ReviewSubject,
  history: readonly VerdictRecord[],
) {
  const checkout = await subject.checkout();
  try {
    const limits = settings.baseChanges;
    if (limits === null) return { checkout, baseChanges: null, baseUnknown: false, taken: [] };
    // A hint for the reviewer, no part of the verdict: without it the review goes on.
    const taken = await checkout.takenNames().catch((error: unknown) => {
      if (ctx.signal.aborted) throw error;
      ctx.log.event("review.names-unread", { head: subject.headSha, error: errorText(error) });
      return [];
    });
    if (taken.length > 0) {
      ctx.log.event("review.names-taken", { head: subject.headSha, files: taken.length });
    }
    const found = await checkout.baseChanges(limits);
    if (found === "unknown") {
      ctx.log.event("review.no-common-commit", { head: subject.headSha });
      return { checkout, baseChanges: null, baseUnknown: true, taken };
    }
    if (found === null) return { checkout, baseChanges: null, baseUnknown: false, taken };
    const { baseTip: base, files } = found;
    const asked =
      !answeredBefore(history, found) &&
      !(await isStillNeeded(deps.kit, scope, threadKey, questionId(found)));
    const shown = files.filter(({ diff }) => diff !== null).length;
    const fields = { head: subject.headSha, base, files: files.length, shown, asked };
    ctx.log.event("review.base-changed", fields);
    return { checkout, baseChanges: asked ? found : null, baseUnknown: false, taken };
  } catch (error) {
    await checkout.release();
    throw error;
  }
}

/** Runs the review turn in a checkout and parses its result, with at most one repair turn. */
async function runReview(
  deps: AgentStepDeps,
  scene: Scene,
  turn: TurnInput,
  ticket: Ticket,
  subject: ReviewSubject,
  history: readonly VerdictRecord[],
  render: (baseChanges: BaseChanges | null, taken: readonly TakenName[]) => RenderedPrompt,
  nonce: string,
): Promise<
  | {
      readonly parsed: ParsedResult<ReviewResult>;
      readonly result: RunResult;
      readonly ticket: Ticket;
      readonly rendered: RenderedPrompt;
      readonly baseChanges: BaseChanges | null;
      readonly baseUnknown: boolean;
      readonly taken: readonly TakenName[];
    }
  | TicketRefusal
> {
  const { ctx } = scene;
  let material;
  try {
    material = await openMaterial(deps, scene, subject, history);
  } catch (error) {
    // Nothing ran: the reservation must not stand and the run's row must not stay open.
    await deps.budget.release(ticket.reservationId);
    await deps.runs.finish(ticket.runId, { state: "exited", exitCode: null, failure: "launch" });
    throw error;
  }
  const { checkout, baseChanges, baseUnknown, taken } = material;
  let processLeft = false;
  try {
    await ctx.heartbeat();
    const rendered = render(baseChanges, taken);
    const run = {
      prompt: rendered.text,
      nonce,
      cwd: checkout.cwd,
      scratchDir: checkout.scratchDir,
      workspaceId: checkout.workspaceId,
      headSha: subject.headSha,
      watch: watchRuns(deps.kit, ctx),
      onActivity: () => ctx.activity(),
      onProcessLeft: () => {
        processLeft = true;
      },
    };
    const first = await runTurn(deps, turn, run, ticket);
    if (first.kind !== "ran") return first;
    const unfinished: ParsedResult<ReviewResult> = {
      ok: false,
      why: "missing",
      detail: "the run did not reach a final answer",
    };
    let { result } = first;
    if (result.ok) {
      // Counted before the answer is judged: a run that cannot be used was paid for all the same.
      const { headSha } = subject;
      const round = { threadKey: scene.threadKey, headSha, step: ROUND_STEPS.review };
      await deps.steps.spend(round);
    }
    let used = first.ticket;
    let parsed = result.ok ? parseReviewResult(result.finalMessage, { nonce }) : unfinished;
    if (!parsed.ok && result.ok) {
      // One bounded repair turn: the validation error goes back, the reviewed material does not.
      ctx.log.event("review.repair", { why: parsed.why });
      const repair = await runTurn(deps, turn, {
        ...run,
        prompt: repairPrompt(parsed, nonce, result.finalMessage),
      });
      if (repair.kind === "ran") {
        result = repair.result;
        used = repair.ticket;
        parsed = result.ok ? parseReviewResult(result.finalMessage, { nonce }) : unfinished;
      }
    }
    if (parsed.ok) {
      const findings = settleSuperseded(parsed.value.findings, baseChanges !== null);
      parsed = { ok: true, value: { ...parsed.value, findings } };
    }
    return { parsed, result, ticket: used, rendered, baseChanges, baseUnknown, taken };
  } finally {
    await checkout.release({ processLeft });
  }
}

/**
 * Builds the handler for `run.internal-review`.
 *
 * Invariants (each has a test):
 * - Consent is read fresh first and again before the post; absent or
 *   unreadable consent ends the job with nothing posted and nothing queued.
 * - The pull request and its head are read fresh; the payload is not trusted
 *   for either.
 * - Nothing happens on a repository this installation does not own, has
 *   not configured, or whose writes are off.
 * - No model is called when a rule decides: the stage is off, the diff is
 *   empty, this head already has a verdict, the loop governor says stop, the
 *   retry brake is spent, no runner may run, or a budget would be exceeded.
 * - Every run that handed back an answer is one round in the step ledger,
 *   whatever the answer was worth. A run without one (a crash, a timeout)
 *   spends only the retry brake.
 * - The verdict comes only from one valid result block carrying this run's
 *   nonce, and binds to the head and the base the run started on. When the
 *   head moved during the run the result is discarded, when the base branch
 *   changed it counts for the reviewed diff only, and the review runs again.
 * - With `distinctFromFixer: require`, no agent that worked on a head Hail's fixer
 *   pushed reviews it, on failover and repair turns included. When that
 *   leaves only paused agents the job waits; when it leaves none, it stops
 *   with one notice. With `prefer` an author runs in either case.
 * - In shadow mode the job may name a commit that was never pushed
 *   (`openSubject`). Its verdict is recorded under a source of its own, which
 *   lets nothing go on, and nothing is posted about it.
 * - What the base did to the same files meanwhile is read before the run,
 *   from the remote. Only when there is such a file does the prompt hold it,
 *   with the question whether the change is still needed, and only until a
 *   review has answered it for the same state of the base's files.
 * - The checkout is released in `finally`; the budget is settled for every
 *   run that started.
 * - Every stop returns exactly one notice job.
 */
export function createReviewHandler(kit: HandlerDeps): StepHandler {
  const deps = agentStepDeps(kit);
  const handle = async (
    ctx: HandlerContext,
    hold: (subject: ReviewSubject) => void,
  ): Promise<OutcomeWithFollowUps> => {
    const { job, log, clock } = ctx;
    const entry = await enterStep(deps, ctx, "review.skipped");
    if (!("scope" in entry)) return entry;
    const { scope, threadKey, settings, consent } = entry;
    const { host, pr } = scope;
    const scene: Scene = { ctx, scope, threadKey, settings };
    const pull = await readPr(scope);
    if (pull?.state !== "open") {
      return { kind: "ignored", reason: "pr-not-open", summary: "the pull request is not open" };
    }
    // What a person sees, and what a notice is about: the head on the code host.
    const at = { threadKey, head: pull.headSha, retryTag: scope.settings.tags.retry };
    const skipped = (reason: string): void => {
      const event = aiSkippedEvent(REVIEW_STEP, threadKey, { run: false, reason });
      if (event !== null) log.event(event.name, event.fields);
    };

    // A round that pushed this head and died before it posted its answer is finished first.
    await finishLostRound(deps, {
      ...{ ctx, scope, threadKey, head: pull.headSha, settings },
      specLines: async () => (await deps.instructionsFor(pull)).specLines,
    });
    if (settings.stages.internal === "off") {
      skipped("stage-off");
      const commit = unpushedCommitOf(scene, pull);
      if (typeof commit === "object" && commit !== null) return commit;
      if (commit !== null) return toShadowGate(scene, pull, commit);
      return {
        kind: "ignored",
        reason: "stage-off",
        summary: "internal review is off for this repository",
        followUps: [stepJob(nextStageKind("internal", settings.stages), threadKey, pull.headSha)],
      };
    }

    const { review } = settings;
    if (review === null) {
      skipped("no-review-role");
      const why = "The internal review is switched on, but no agent is configured for it.";
      const what = "The internal review did not run.";
      return stopWith(
        stopNotice("config-invalid", at, { reason: "review-not-configured", what, why }, [
          "Ask the operator to configure the review role or to switch the stage off.",
        ]),
        "no agent is configured for the review",
      );
    }

    const history = await deps.verdicts.history(threadKey);
    const subject = await openSubject(deps, scene, pull, history);
    if (!("headSha" in subject)) return subject;
    hold(subject);
    const { headSha, unpushed } = subject;
    const again = unpushed
      ? unpushedReviewJob(threadKey, pull.headSha, headSha)
      : stepJob(REVIEW_KIND, threadKey, headSha);
    const present = unpushed ? null : await presentBase(scope, pull, history);
    const newest = present === null ? undefined : internalAt(history, headSha, present).at(-1);
    // A person has said that the change is still needed: this commit is reviewed once more, without the question.
    const answered = await isAnswered(kit, scope, threadKey, newest);
    const recorded = answered ? undefined : newest;
    const files = await subject.files();
    const changed = files.map((file) => file.path);
    const needed = shouldReview({
      headSha,
      reviewedHeads: recorded === undefined ? [] : [headSha],
      headTree: undefined,
      settledTrees: undefined,
      securityPaths: [],
      carry: undefined,
      changedFiles: changed,
      pathClasses: [],
      explicitRequest: false,
    });
    if (!needed.run) {
      skipped(needed.reason);
      const madeOn = recorded === undefined ? null : reviewedBaseOf(recorded);
      if (recorded !== undefined && madeOn !== null) {
        // The verdict exists; finish what an earlier job may not have: the post and the routing.
        return publish(
          deps,
          scene,
          { headSha, base: madeOn },
          recorded.verdict,
          storedSummary(recorded),
          storedFindings(recorded),
          supersededBefore(history, headSha, recorded),
        );
      }
      const { reason } = needed;
      if (settings.stages.internal === "advisory") {
        if (unpushed) return toShadowGate(scene, pull, headSha);
        const next = stepJob(nextStageKind("internal", settings.stages), threadKey, headSha);
        const summary = "there is nothing to review; an advisory review holds nothing up";
        return { kind: "ignored", reason, summary, followUps: [next] };
      }
      const what = "The internal review did not run.";
      const why = "The pull request changes no files, so there is nothing to review.";
      return stopWith(
        stopNotice("gate-blocked", at, { reason, what, why }, ["Close it if it is not needed."]),
        "the diff is empty; a person decides",
      );
    }

    const diff = await subject.diff();
    const retryKey = { threadKey, headSha, step: REVIEW_STEP };
    const unusable = await deps.steps.read(retryKey);
    const internal = history.filter(
      ({ source }) => source === INTERNAL_SOURCE || (unpushed && source === UNPUSHED_SOURCE),
    );
    const governed = await governRound(
      deps,
      {
        ...{ threadKey, headSha: pull.headSha, step: "review" },
        ...(unpushed ? { unpushedSha: headSha } : {}),
      },
      log,
    );
    if (governed.stopped !== null) {
      skipped("loop-governor");
      return governed.stopped;
    }
    const advisory = settings.stages.internal === "advisory";
    const unusableStop = (reason: string, detail: string): OutcomeWithFollowUps =>
      stopWith(
        reviewUnusableNotice(at, reason, detail),
        "the review produced no usable result within its retries",
      );
    if (unusable > settings.maxAutoRetries) {
      skipped("retry-brake");
      return unusableStop("no-result", "Earlier reviews of this commit produced no usable result.");
    }

    const authors =
      settings.distinctFromFixer === "off" ? [] : await authorsOf(deps, threadKey, headSha);
    const nonce = deps.newNonce();
    const base = await readReviewedBase(scope, pull, diff, log);
    const instructions = await deps.instructionsFor(pull);
    logIgnoredSpec(log, instructions, headSha);
    logRepoInstructions(log, instructions, headSha);
    const prior = [...internal].reverse().find((record) => record.verdict === "changes");
    const render = (baseChanges: BaseChanges | null, taken: readonly TakenName[]): RenderedPrompt =>
      renderReviewPrompt({
        pull,
        headSha,
        files,
        diff,
        priorFindings: prior === undefined ? [] : storedFindings(prior),
        instructions,
        ...{ baseChanges, taken },
        settings: review,
        nonce,
      });
    const turn: TurnInput = {
      jobId: job.id,
      threadKey,
      repo: pr.repo.slug,
      role: review.assignment.role,
      profile: "read-only",
      settings: review,
      round: internal.length + 1,
      repoConfigTrusted: !pull.headIsFork && consent.authorTrusted,
      exclude: authors,
      excludeIsPreference: settings.distinctFromFixer === "prefer",
      ...waitNotices(kit, ctx, scope, at),
      now: clock.now(),
      queuedAt: job.createdAt,
      log,
    };
    const ticket = await openTicket(deps, turn);
    if ("kind" in ticket) {
      skipped(ticket.kind === "halt" ? "no-usable-runner" : "budget-exhausted");
      return refusalStop(ticket, at);
    }
    const ran = await runReview(deps, scene, turn, ticket, subject, internal, render, nonce);
    if ("kind" in ran) return refusalStop(ran, at);
    const { rendered, baseChanges, taken } = ran;

    // A review binds to a commit: the head is read again before the result may count.
    const fresh = await host.prs.get(pr);
    if (unpushed && fresh.state === "open" && !stillUnpushed(scene, fresh, pull.headSha)) {
      return leftBehind(scene, fresh);
    }
    if (fresh.state !== "open" || fresh.headSha !== pull.headSha) {
      log.event("review.discarded", { reason: "head-moved", head: headSha });
      return {
        kind: "superseded",
        reason: "head-moved",
        summary: "the head moved during the review; its result was discarded",
        followUps: fresh.state === "open" ? [stepJob(REVIEW_KIND, threadKey, fresh.headSha)] : [],
      };
    }

    const context = {
      changedFiles: changed,
      suppliedInFull: rendered.coverage.suppliedInFull,
      filesRead: null,
    };
    const decision: VerdictDecision = decideVerdict(ran.parsed, headSha, context);
    // A review binds to its base as well: a result for another one is kept for that one only.
    const retargeted = fresh.baseBranch !== pull.baseBranch;
    const baseChanged = (): OutcomeWithFollowUps => {
      log.event("review.retargeted", { head: headSha });
      return {
        kind: "superseded",
        reason: "base-changed",
        summary: "the base branch changed during the review; it is reviewed again",
        followUps: [again],
      };
    };
    if (decision.verdict === "unparseable" && retargeted) return baseChanged();
    if (decision.verdict === "unparseable") {
      log.event("review.unusable", { reason: decision.reason, head: headSha });
      if (advisory) {
        if (unpushed) return toShadowGate(scene, pull, headSha);
        return {
          kind: "done",
          reason: "review-advisory-unusable",
          summary: "the advisory review produced no usable result; the thread moves on",
          followUps: [stepJob(nextStageKind("internal", settings.stages), threadKey, headSha)],
        };
      }
      const spent = await deps.steps.spend(retryKey);
      if (decideRetry(retryKey, spent, settings.maxAutoRetries).kind === "retry") {
        return {
          kind: "done",
          reason: "review-unusable-retry",
          summary: "the review produced no usable result; it runs once more",
          followUps: [again],
        };
      }
      return unusableStop(decision.reason, withAdvice(decision.detail, ran.result.failure));
    }

    const said = ran.parsed.ok ? ran.parsed.value.summary : "";
    const noted = ran.baseUnknown
      ? withUnknownBaseNote(said)
      : withBaseChangeNote(said, baseChanges);
    const summary = withRepoInstructionsNote(
      withIgnoredSpecNote(noted, instructions),
      instructions,
      files,
    );
    const reported = [...decision.blocking, ...decision.minor];
    // The host's own finding comes after the verdict was decided, so it cannot turn one.
    const findings = [...reported, ...takenNamesFindings(taken, reported)];
    // The diff of a commit of shadow mode is made here, so only the branch can differ.
    const rebased = unpushed ? retargeted : await baseLeft(scope, pull, fresh, base);
    // That the base does the work already is true of this branch only, whatever the diff is elsewhere.
    const madeOn = findings.some(isSuperseded) ? { ...base, branchOnly: true as const } : base;
    const detail = {
      ...verdictDetail(summary, findings, advisory),
      // After a change during the run it is not certain which branch was compared; the diff is.
      // Nor which base the answer about the need for the change is about: that is asked again.
      ...(rebased ? {} : stillNeededDetail(baseChanges, findings)),
      ...baseDetail(rebased ? { ...madeOn, branch: null } : madeOn),
      ...(unpushed ? { [SHADOW_FLAG]: true, builtOn: pull.headSha } : {}),
    };
    await deps.verdicts.record({
      threadKey,
      headSha,
      source: unpushed ? UNPUSHED_SOURCE : INTERNAL_SOURCE,
      verdict: decision.verdict,
      cycle: internal.length + 1,
      detail,
      runner: ran.ticket.runner.id,
      promptVersion: rendered.version,
      specLines: [...instructions.specLines],
      coverage: coverageSummary(context),
      ...(ran.result.model === null ? {} : { model: ran.result.model }),
      ...(ran.ticket.effort === undefined ? {} : { effort: ran.ticket.effort }),
    });
    log.event("review.verdict", {
      verdict: decision.verdict,
      reason: decision.reason,
      head: headSha,
      blocking: decision.blocking.length,
      advisory,
    });
    if (rebased) return baseChanged();
    if (unpushed) {
      return afterShadowReview(scene, pull, { headSha, verdict: decision.verdict, detail });
    }
    return publish(
      deps,
      scene,
      { headSha, base: madeOn },
      decision.verdict,
      summary,
      findings,
      supersededBefore(history, headSha),
    );
  };
  return async (ctx) => {
    let held: ReviewSubject | undefined;
    try {
      return await handle(ctx, (subject) => {
        held = subject;
      });
    } finally {
      await held?.close();
    }
  };
}

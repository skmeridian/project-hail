/**
 * The `run.external-agent` handler: a local agent reviews a commit on behalf
 * of an external reviewer. It runs the agent the way the internal review
 * does, stores what came of it and posts it; the external stage then judges
 * the stored result like any other reviewer's answer.
 */
import type { Handler, JsonObject } from "../../core/types.js";
import { AGENT_REASONS } from "../../reviewers/agent.js";
import type { AgentReviewLauncher } from "../../reviewers/agent.js";
import type { ReviewedAuthor } from "../../reviewers/types.js";
import { barsFor } from "../../runners/independence.js";
import { repoContentTrusted } from "../consent/types.js";
import { decideVerdict } from "../verdict.js";
import { NoAgentNowError, openTicket } from "./agentTurn.js";
import type { Ticket, TicketRefusal, TurnInput } from "./agentTurn.js";
import { consentBlockers, ignore, isOutcome } from "./common.js";
import {
  AGENT_REVIEW_POST_EFFECT,
  readAgentReview,
  recordAgentReview,
} from "./externalAgentRecord.js";
import type { AgentReviewKey, StoredAgentReview } from "./externalAgentRecord.js";
import { isLongWait, noteAgentWait } from "./externalAgentWait.js";
import { headAuthors } from "./headAuthors.js";
import { logIgnoredSpec, withIgnoredSpecNote } from "./ignoredSpec.js";
import { waitNotices } from "./pausedNotice.js";
import { agentStepDeps } from "./ports.js";
import type { AgentStepDeps } from "./ports.js";
import { postOnce, readConsentOrRetry, stopIfOff } from "./post.js";
import { logRepoInstructions, withRepoInstructionsNote } from "./repoInstructions.js";
import { renderReview, reviewNeedle } from "./reviewPost.js";
import type { ReviewPosting } from "./reviewPost.js";
import { baseLeft, diffHash } from "./reviewedBase.js";
import { renderReviewPrompt } from "./reviewPrompt.js";
import { runReview } from "./reviewRun.js";
import type { ReviewRan } from "./reviewRun.js";
import { INTERNAL_SOURCE, ownershipLost } from "./shared.js";
import { openStage } from "./stageKit.js";
import type { StageDeps, StageOutcome } from "./stageKit.js";
import { firstStage, stepJob } from "./stages.js";
import { reviewTurns, turnDetail } from "./turns.js";

/** Log event of a job this handler ended without acting. */
const EVENT = "external-agent.skipped";

/**
 * The launcher of composition: it does nothing. The request is the summon the
 * external stage records on the effect ledger; the stage queues the job for
 * every recorded request without a result, so nothing is lost between the two.
 */
export const RECORDED_REQUEST_LAUNCHER: AgentReviewLauncher = {
  launch: () => Promise.resolve(),
};

function requestIn(payload: JsonObject): (AgentReviewKey & { readonly headSha: string }) | null {
  const { headSha, reviewer, attempt } = payload;
  if (typeof headSha !== "string" || typeof reviewer !== "string") return null;
  if (typeof attempt !== "number" || !Number.isInteger(attempt) || attempt < 1) return null;
  return { headSha, reviewerId: reviewer, attempt };
}

/** Stored when the author is not known and the reviewer has to differ from it. */
const AUTHOR_UNKNOWN: StoredAgentReview["outcome"] = {
  kind: "unavailable",
  reason: AGENT_REASONS.authorUnknown,
};

const declined = (reason: string, retryable: boolean): StoredAgentReview["outcome"] => ({
  kind: "declined",
  reason,
  retryable,
});

/** Why no run could start, as a result: no review happened. */
function refused(refusal: TicketRefusal): StoredAgentReview["outcome"] {
  if (refusal.kind === "budget") return declined(AGENT_REASONS.budget, false);
  if (refusal.kind === "reads-outside") {
    return { kind: "unavailable", reason: AGENT_REASONS.readsOutside };
  }
  return {
    kind: "unavailable",
    reason: refusal.barred === true ? AGENT_REASONS.barred : AGENT_REASONS.none,
  };
}

/**
 * Opens a ticket and runs the review.
 *
 * Invariant: a pause that ends by itself (a budget that opens again, a usage
 * limit, an account in use) is a wait, as in the internal review: the error
 * goes on to the job runner, and `onWait` learns the end first. A pause only a
 * person can end is a result: no review happened, and the chain decides what
 * that means. It is not asked again by itself, because the cause stays; a
 * person's `retry` asks once more.
 */
async function runOnce(
  deps: AgentStepDeps,
  turn: TurnInput,
  run: (input: TurnInput, ticket: Ticket) => Promise<ReviewRan | TicketRefusal>,
  onWait: (until: Date, budget: boolean) => Promise<void>,
): Promise<ReviewRan | StoredAgentReview["outcome"]> {
  let forPerson = false;
  const input: TurnInput = {
    ...turn,
    onHeld: () => {
      forPerson = true;
      return Promise.resolve();
    },
  };
  try {
    const ticket = await openTicket(deps, input);
    const ran = "kind" in ticket ? ticket : await run(input, ticket);
    return "kind" in ran ? refused(ran) : ran;
  } catch (error) {
    if (!(error instanceof NoAgentNowError)) throw error;
    if (forPerson) return declined(AGENT_REASONS.paused, false);
    if (error.retryAt !== undefined) await onWait(error.retryAt, error.untilReset === true);
    throw error;
  }
}

/**
 * Builds the handler for `run.external-agent`.
 *
 * Invariants:
 * - The stage must be on, the reviewer must be a configured agent reviewer
 *   of this repository, and consent is read fresh before the run and again
 *   before the post.
 * - Idempotent per (reviewer, head, attempt): a request that has a result is
 *   never run again; a repeated job only finishes the post and hands the
 *   thread back to the external stage.
 * - The result binds to the head the run started on. When the head moved, it
 *   is discarded and nothing is recorded or posted. So it is when the base
 *   branch changed during the run.
 * - A crash, a timeout, an unusable answer, or a budget or a pause that does
 *   not end by itself is recorded as "no review happened", never as a pass.
 * - While a pause that ends by itself lasts, nothing is recorded as a result:
 *   the job waits, and the same request is reviewed afterwards. The third
 *   pause at a commit, or two days of paused time, posts one notice; the job
 *   goes on waiting.
 * - Every agent of Hail's that wrote a commit of the pull request is an author
 *   (`headAuthors`). Under `notFixer: require` a change whose authors are not
 *   known is not reviewed at all: no agent could be shown to be independent.
 * - The agent gets a read-only checkout and no code-host credential; the
 *   host posts the result, held back in shadow mode.
 */
export function externalAgentHandler(deps: StageDeps): Handler {
  const agents = agentStepDeps(deps);
  return async (ctx): Promise<StageOutcome> => {
    const { log, clock, job } = ctx;
    const { threadKey } = job;
    const target = await openStage(deps, ctx, EVENT);
    if (isOutcome(target)) return target;
    const { pull, pr, host } = target;
    const head = pull.headSha;
    const stages = deps.stages(pr.repo);
    if (stages.external === "off") {
      return ignore(ctx, EVENT, "stage-off", "external review is switched off here");
    }
    const request = requestIn(job.payload);
    const settings =
      request === null ? undefined : deps.externalReview(pr.repo)?.agents?.get(request.reviewerId);
    if (request === null || settings === undefined) {
      return ignore(ctx, EVENT, "no-such-reviewer", "no agent reviewer of this name is configured");
    }
    const moved = (now: string): StageOutcome => {
      log.event("external-agent.discarded", { reason: "head-moved", head: request.headSha });
      return {
        kind: "superseded",
        reason: "head-moved",
        summary: "the head moved; the review of the earlier commit does not count",
        followUps: [stepJob(firstStage(stages), threadKey, now)],
      };
    };
    if (request.headSha !== head) return moved(head);

    let review = await readAgentReview(deps, target, threadKey, head, request);
    if (review === null) {
      const consent = await readConsentOrRetry(deps, pr);
      if (!consent.granted) {
        return {
          ...ignore(ctx, EVENT, "no-consent", `consent is absent (${consent.reason})`),
          blockers: consentBlockers(consent.reason),
        };
      }
      await stopIfOff(deps, ctx, target, threadKey);
      const written = await headAuthors(agents, target, threadKey, pull);
      const authors: readonly string[] = written.runners;
      const [first] = authors;
      let author: ReviewedAuthor =
        written.kind === "runners" && first !== undefined
          ? { kind: "runner", runner: first }
          : { kind: written.kind === "not-hail" ? "not-hail" : "unknown" };
      const unproven = written.kind === "unknown" && settings.notFixer !== "off";
      if (unproven) {
        const { why } = written;
        log.event("external-agent.author-unknown", { head, rule: settings.notFixer, why });
      }
      const history = await deps.verdicts.history(threadKey);
      // On whatever base it was: the agent has read this commit.
      const reviewers = history
        .filter(({ source, headSha }) => source === INTERNAL_SOURCE && headSha === head)
        .flatMap((row) => row.runner ?? []);
      const [files, diff, instructions] = await Promise.all([
        host.prs.files(pr),
        host.prs.diff(pr),
        agents.instructionsFor(pull),
      ]);
      logIgnoredSpec(log, instructions, head);
      logRepoInstructions(log, instructions, head);
      const nonce = agents.newNonce();
      const rendered = renderReviewPrompt({
        ...{ pull, headSha: head, files, diff, instructions, nonce },
        priorFindings: [],
        // What the base did meanwhile is told to the internal review only.
        ...{ baseChanges: null, taken: [] },
        settings: settings.role,
      });
      const waits = waitNotices(deps, ctx, target, { threadKey, head });
      const turn: TurnInput = {
        jobId: job.id,
        threadKey,
        repo: pr.repo.slug,
        role: settings.role.assignment.role,
        profile: "read-only",
        settings: settings.role,
        turns: reviewTurns(history.filter((row) => row.source === request.reviewerId)),
        bars: [
          ...barsFor("reviewers.distinct_from_fixer", settings.notFixer, authors),
          ...barsFor("reviewers.distinct_from_reviewer", settings.notReviewer, reviewers),
        ],
        look: agents.readingLook(),
        repoConfigTrusted: repoContentTrusted(consent, pull.headIsFork),
        // A pause that only a person can end is told in the notice of the stage.
        onCheckoutsLeft: waits.onCheckoutsLeft,
        now: clock.now(),
        queuedAt: job.createdAt,
        log,
      };
      const ran =
        unproven && settings.notFixer === "require"
          ? AUTHOR_UNKNOWN
          : await runOnce(
              agents,
              turn,
              (input, ticket) =>
                runReview(agents, ctx, input, ticket, {
                  ...{ scope: target, headSha: head, nonce, baseLimits: null, history: [] },
                  render: () => rendered,
                  checkout: () =>
                    agents.checkouts.acquire({
                      ...{ pull, headSha: head, threadKey, jobId: job.id },
                      ...{ profile: "read-only", signal: ctx.signal },
                    }),
                }),
              async (until, budget) => {
                const at = { threadKey, head, ...request };
                const tally = await noteAgentWait(deps, target, at, until);
                if (isLongWait(tally)) await waits.onLongWait({ ...tally, until, budget });
              },
            );
      // Before the read below: a change of the base after it is newer than the result, so the stage drops it.
      const at = clock.now().toISOString();
      // A review binds to a commit: the head is read again before the result may count.
      const fresh = await host.prs.get(pr);
      if (fresh.state !== "open") {
        return ignore(ctx, EVENT, "not-open", "the pull request was closed during the review");
      }
      if (fresh.headSha !== head) return moved(fresh.headSha);
      const base = { branch: pull.baseBranch, diff: diffHash(diff), tip: null };
      if (await baseLeft(target, pull, fresh, base)) {
        log.event("external-agent.discarded", { reason: "base-changed", head });
        return {
          kind: "superseded",
          reason: "base-changed",
          summary: "the base branch changed during the review; it is asked for again",
          followUps: [stepJob("run.external-review", threadKey, head)],
        };
      }

      const runner = "kind" in ran ? "" : ran.ticket.runner.id;
      // Of several authors the reviewing one is named, so that the verdict's own check sees it.
      if (authors.includes(runner)) author = { kind: "runner", runner };
      if ("kind" in ran) {
        review = { outcome: ran, at, runner, author, summary: "", findings: [] };
      } else {
        const decision = decideVerdict(ran.parsed, head, {
          changedFiles: files.map((file) => file.path),
          suppliedInFull: rendered.coverage.suppliedInFull,
          heldChange: ran.heldChange,
          filesRead: null,
        });
        const unusable = decision.verdict === "unparseable";
        review = {
          outcome: unusable
            ? declined(AGENT_REASONS.unusable, true)
            : { kind: decision.verdict === "pass" ? "approved" : "changes" },
          ...{ at, runner, author, ...turnDetail(ran.ticket) },
          summary:
            !unusable && ran.parsed.ok
              ? withRepoInstructionsNote(
                  withIgnoredSpecNote(ran.parsed.value.summary, instructions),
                  instructions,
                  files,
                )
              : "",
          findings: unusable ? [] : [...decision.blocking, ...decision.minor],
        };
      }
      await recordAgentReview(deps, target, threadKey, head, request, review);
      const reason = "reason" in review.outcome ? { why: review.outcome.reason } : {};
      log.event("external-agent.result", {
        ...{ reviewer: request.reviewerId, attempt: request.attempt, head, runner },
        ...{ result: review.outcome.kind, ...reason },
      });
    }

    const { kind } = review.outcome;
    if (kind === "approved" || kind === "changes") {
      const posting: ReviewPosting = {
        headSha: head,
        // An external verdict binds to the commit only, so its post names no base.
        base: { branch: null, diff: null },
        verdict: kind === "approved" ? "pass" : "changes",
        advisory: stages.external === "advisory",
        summary: review.summary,
        findings: review.findings,
        // Such a post has a name of its own for every request.
        supersededBefore: 0,
        reviewer: { id: request.reviewerId, attempt: request.attempt },
      };
      const show = {
        markerNamespace: target.settings.markerNamespace,
        commandTags: Object.values(target.settings.tags),
      };
      const needle = reviewNeedle(posting, show);
      const posted = await postOnce(deps, ctx, target, {
        threadKey,
        effectKind: AGENT_REVIEW_POST_EFFECT,
        effectKey: `${request.reviewerId}:${head}:${String(request.attempt)}`,
        head,
        body: renderReview(posting, show),
        isThisPost: (comment) => comment.body.includes(needle),
      });
      if (posted === "not-owned") throw ownershipLost();
      if (posted === "no-consent") {
        return ignore(ctx, EVENT, "no-consent", "the review was not posted; nothing was queued");
      }
    }
    return {
      kind: "done",
      reason: `external-agent-${kind}`,
      summary: `review of ${head.slice(0, 12)} for ${request.reviewerId}: ${kind}`,
      followUps: [stepJob("run.external-review", threadKey, head)],
    };
  };
}

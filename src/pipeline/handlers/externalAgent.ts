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
import { decideVerdict } from "../verdict.js";
import { NoAgentNowError, openTicket } from "./agentTurn.js";
import type { TicketRefusal, TurnInput } from "./agentTurn.js";
import { ignore, isOutcome } from "./common.js";
import {
  AGENT_REVIEW_POST_EFFECT,
  readAgentReview,
  recordAgentReview,
} from "./externalAgentRecord.js";
import type { AgentReviewKey, StoredAgentReview } from "./externalAgentRecord.js";
import { authorsOf } from "./fixAuthor.js";
import { logIgnoredSpec, withIgnoredSpecNote } from "./ignoredSpec.js";
import { waitNotices } from "./pausedNotice.js";
import { agentStepDeps } from "./ports.js";
import type { AgentStepDeps } from "./ports.js";
import { postOnce, readConsentOrRetry } from "./post.js";
import { logRepoInstructions, withRepoInstructionsNote } from "./repoInstructions.js";
import { renderReview, reviewNeedle } from "./reviewPost.js";
import type { ReviewPosting } from "./reviewPost.js";
import { baseLeft, diffHash } from "./reviewedBase.js";
import { renderReviewPrompt } from "./reviewPrompt.js";
import { runReview } from "./reviewRun.js";
import type { ReviewRan } from "./reviewRun.js";
import { INTERNAL_SOURCE, ownershipLost } from "./shared.js";
import { openStage } from "./stageKit.js";
import type { DistinctRule, ExternalAgentSettings, StageDeps, StageOutcome } from "./stageKit.js";
import { firstStage, stepJob } from "./stages.js";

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

/**
 * Which agents may not review, strictest first. The first list holds every
 * agent the reviewer should differ from; the second, tried only when the
 * first leaves nobody who can run, holds those it must differ from. Pure.
 */
export function barredTiers(
  settings: Pick<ExternalAgentSettings, "notFixer" | "notReviewer">,
  authors: readonly string[],
  reviewers: readonly string[],
): readonly (readonly string[])[] {
  const under = (...rules: DistinctRule[]): string[] => [
    ...new Set([
      ...(rules.includes(settings.notFixer) ? authors : []),
      ...(rules.includes(settings.notReviewer) ? reviewers : []),
    ]),
  ];
  const strict = under("require", "prefer");
  const required = under("require");
  return strict.length === required.length ? [strict] : [strict, required];
}

/** Stored when the author is not known and the reviewer has to differ from it. */
const AUTHOR_UNKNOWN: StoredAgentReview["outcome"] = {
  kind: "unavailable",
  reason: AGENT_REASONS.authorUnknown,
};

/**
 * Who wrote the head, as far as Hail can show.
 *
 * Invariant: a head without a record of a fixer is `unknown`, not `human`. A
 * branch update, or an agent Hail has no record of, leaves the same gap.
 */
async function authorOf(
  deps: StageDeps,
  threadKey: string,
  head: string,
  [first]: readonly string[],
): Promise<ReviewedAuthor> {
  if (first !== undefined) return { kind: "runner", runner: first };
  const person = (await deps.pushedByPerson?.(threadKey, head)) === true;
  return { kind: person ? "human" : "unknown" };
}

const declined = (reason: string, retryable: boolean): StoredAgentReview["outcome"] => ({
  kind: "declined",
  reason,
  retryable,
});

/** Why no run could start, as a result: no review happened. */
function refused(refusal: TicketRefusal): StoredAgentReview["outcome"] {
  return refusal.kind === "budget"
    ? declined(AGENT_REASONS.budget, true)
    : { kind: "unavailable", reason: AGENT_REASONS.none };
}

/**
 * Runs the review with the strictest list of barred agents that leaves
 * somebody to run it.
 *
 * Invariant: an agent that must not review never does, on failover and repair
 * included. Agents that are all paused (a usage limit) are a result, not a
 * wait: no review happened, and the chain decides what that means. A pause that
 * says nothing about the agents, such as an account in use, is a wait. Asking
 * again is allowed (it costs nothing while they are paused), so a person's
 * `retry` works once the limit has passed.
 */
async function runDistinct(
  deps: AgentStepDeps,
  turn: Omit<TurnInput, "exclude">,
  tiers: readonly (readonly string[])[],
  run: (
    input: TurnInput,
    ticket: Exclude<Awaited<ReturnType<typeof openTicket>>, TicketRefusal>,
  ) => Promise<ReviewRan | TicketRefusal>,
): Promise<ReviewRan | StoredAgentReview["outcome"]> {
  let last: StoredAgentReview["outcome"] = declined(AGENT_REASONS.paused, false);
  for (const [index, exclude] of tiers.entries()) {
    if (index > 0) turn.log.event("external-agent.not-distinct", { role: turn.role });
    const input: TurnInput = { ...turn, exclude };
    try {
      const ticket = await openTicket(deps, input);
      const ran = "kind" in ticket ? ticket : await run(input, ticket);
      if (!("kind" in ran)) return ran;
      last = refused(ran);
      if (ran.kind === "budget") return last;
    } catch (error) {
      if (!(error instanceof NoAgentNowError)) throw error;
      last = declined(AGENT_REASONS.paused, true);
    }
  }
  return last;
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
 * - A crash, a timeout, an unusable answer, a usage limit or a spent budget
 *   is recorded as "no review happened", never as a pass.
 * - Under `notFixer: require` a head whose author is not known is not
 *   reviewed at all: no agent could be shown to be independent of it.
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
        return ignore(ctx, EVENT, "no-consent", `consent is absent (${consent.reason})`);
      }
      const authors = await authorsOf(agents, threadKey, head);
      let author = await authorOf(deps, threadKey, head, authors);
      const unproven = author.kind === "unknown" && settings.notFixer !== "off";
      if (unproven) {
        log.event("external-agent.author-unknown", { head, rule: settings.notFixer });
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
      const turn: TurnInput = {
        jobId: job.id,
        threadKey,
        repo: pr.repo.slug,
        role: settings.role.assignment.role,
        profile: "read-only",
        settings: settings.role,
        round: history.filter((row) => row.source === request.reviewerId).length + 1,
        repoConfigTrusted: !pull.headIsFork && consent.authorTrusted,
        // A pause that only a person can end is told in the notice of the stage.
        onCheckoutsLeft: waitNotices(deps, ctx, target, { threadKey, head }).onCheckoutsLeft,
        now: clock.now(),
        queuedAt: job.createdAt,
        log,
      };
      const tiers = barredTiers(settings, authors, reviewers);
      const ran =
        unproven && settings.notFixer === "require"
          ? AUTHOR_UNKNOWN
          : await runDistinct(agents, turn, tiers, (input, ticket) =>
              runReview(agents, ctx, input, ticket, {
                ...{ scope: target, headSha: head, nonce, baseLimits: null, history: [] },
                render: () => rendered,
                checkout: () =>
                  agents.checkouts.acquire({
                    ...{ pull, headSha: head, threadKey, jobId: job.id },
                    ...{ profile: "read-only", signal: ctx.signal },
                  }),
              }),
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
          filesRead: null,
        });
        const unusable = decision.verdict === "unparseable";
        review = {
          outcome: unusable
            ? declined(AGENT_REASONS.unusable, true)
            : { kind: decision.verdict === "pass" ? "approved" : "changes" },
          ...{ at, runner, author },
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

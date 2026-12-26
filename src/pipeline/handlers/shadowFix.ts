/**
 * A further fix round of shadow mode. It starts from a commit that an
 * earlier round made and nobody received, and answers the review of it.
 */
import type { OutcomeWithFollowUps } from "../../core/followUps.js";
import type { PullRequest } from "../../forge/types.js";
import { repoContentTrusted } from "../consent/types.js";
import { ROUND_STEPS } from "../limits/roundSteps.js";
import { openTicket } from "./agentTurn.js";
import { reviewersAt } from "./turns.js";
import type { TurnInput } from "./agentTurn.js";
import type { FixSettings } from "./fixPorts.js";
import type { FixPromptInput } from "./fixPrompt.js";
import { FIX_STEP } from "./fixPush.js";
import type { FixScene } from "./fixPush.js";
import { renderFixSummary } from "./fixAfter.js";
import { answeredAt } from "./fixClaims.js";
import { fixTurn, runFixRound } from "./fixRound.js";
import { internalWork } from "./fixWork.js";
import { logIgnoredSpec } from "./ignoredSpec.js";
import { logRepoInstructions } from "./repoInstructions.js";
import { waitNotices } from "./pausedNotice.js";
import type { AgentStepDeps } from "./ports.js";
import type { Scene } from "./reviewPost.js";
import { openUnpushed } from "./reviewSubject.js";
import { governRound, heldStop, refusalStop, stopNotice, stopWith } from "./shared.js";
import type { StepEntry } from "./shared.js";
import {
  markAccepted,
  toShadowGate,
  endShadowRound,
  keepFixSummary,
  newestUnpushedAt,
  resumeShadowedFix,
  unpushedReviewJob,
} from "./shadowLoop.js";

/**
 * Runs one round on `commit`, which `openUnpushed` has not opened yet.
 *
 * Invariants:
 * - The findings are those of the review of this very commit. External
 *   findings, review threads and checks belong to the head on the code host
 *   and are not handed on again.
 * - A pull request on hold is not worked on, as at a head.
 * - The limits are the ordinary ones: the governor, the retry brake and the
 *   budget. Each ends the loop in one notice, about the head a person can see.
 * - Nothing is pushed, replied, resolved or posted, and no pass is recorded.
 * - A repeated job goes on from the commit the round made; it runs no model.
 */
export async function runShadowFix(
  deps: AgentStepDeps,
  scene: Scene,
  entry: Pick<StepEntry, "consent">,
  pull: PullRequest,
  commit: string,
  fix: FixSettings | null,
): Promise<OutcomeWithFollowUps> {
  const { ctx, scope, threadKey, settings } = scene;
  const at = { threadKey, head: pull.headSha, retryTag: scope.settings.tags.retry };
  const resumed = await resumeShadowedFix(deps, scene, pull, commit);
  if (resumed !== null) return resumed;

  const review = newestUnpushedAt(await deps.verdicts.history(threadKey), commit, pull.baseBranch);
  if (review === null) {
    return {
      kind: "ignored",
      reason: "no-verdict-at-head",
      summary: "the commit of shadow mode has no review to answer",
      followUps: [unpushedReviewJob(threadKey, pull.headSha, commit)],
    };
  }
  const { findings, blockingIds } = internalWork(review, {
    stages: settings.stages,
    fixSeverities: settings.fixSeverities,
    answeredBefore: await answeredAt(deps, scope, threadKey, commit),
  });
  if (findings.length === 0) return toShadowGate(scene, pull, commit);
  if (fix === null) {
    const notice = stopNotice("gate-blocked", at, {
      reason: "no-fixer",
      what: "The findings of this shadow run are waiting for a person.",
      why: "The review of the stored fix asks for changes, and this repository has no fixer.",
    });
    return stopWith(notice, "this repository has no fixer; the loop of shadow mode ends");
  }

  const held = await heldStop(deps.kit, scope, at, ctx.log, "start", pull);
  if (held !== null) return held;
  const spent = await deps.steps.byHead(threadKey, ROUND_STEPS.fix);
  const question = { threadKey, headSha: pull.headSha, unpushedSha: commit, step: "fix" as const };
  const governed = await governRound(deps, question, ctx.log);
  if (governed.stopped !== null) return governed.stopped;
  const { lineAllowance } = governed;
  if (
    (await deps.steps.read({ threadKey, headSha: commit, step: FIX_STEP })) >
    settings.maxAutoRetries
  ) {
    const notice = stopNotice("fix-failed", at, {
      reason: "no-result",
      what: "The fixer produced no usable result.",
      why: "Earlier fix runs for a commit of this shadow run handed back no usable result.",
    });
    return stopWith(notice, "the fix retry brake is spent");
  }

  const opened = await openUnpushed(scene, pull, commit, "workspace-write", (request) =>
    deps.unpushedCheckouts.acquireFix(request),
  );
  if ("kind" in opened) return opened;
  try {
    const nonce = deps.newNonce();
    const instructions = await deps.instructionsFor(pull);
    logIgnoredSpec(ctx.log, instructions, commit);
    logRepoInstructions(ctx.log, instructions, commit);
    const input: FixPromptInput = {
      ...{ pull, headSha: commit, files: opened.files, diff: opened.diff },
      ...{ findings, threads: [], instructions, settings: fix.fix, nonce },
      lineAllowance,
      checkOutput: "",
    };
    const turn: TurnInput = {
      ...(await fixTurn(
        deps,
        scene,
        fix,
        spent,
        repoContentTrusted(entry.consent, pull.headIsFork),
        () => reviewersAt([review], commit),
      )),
      look: deps.readingLook(),
      ...waitNotices(deps.kit, ctx, scope, at),
    };
    const ticket = await openTicket(deps, turn);
    if ("kind" in ticket) return refusalStop(ticket, at);
    const round: FixScene = {
      ...{ ...scene, fix, pull, findings, startSha: commit },
      ...{ specLines: instructions.specLines, threadIds: [], shown: {}, lineAllowance },
      internalIds: findings.map(({ id }) => id),
    };
    const ended = await runFixRound(deps, round, input, turn, ticket, () =>
      Promise.resolve(opened),
    );
    if (!("newHead" in ended)) return ended;
    const { newHead, result, judged, unanswered, mode, checks } = ended;
    const summary = [newHead, result.summary, judged, unanswered, settings] as const;
    const text = renderFixSummary(...summary, mode !== "answered", checks);
    await keepFixSummary(deps, scene, commit, text);
    if (ended.mode === "answered") {
      const settled = ended.judged.filter((claim) => claim.judgement === "accepted");
      const open = blockingIds.filter((id) => !settled.some((claim) => claim.finding === id));
      if (open.length === 0) {
        await markAccepted(deps, scene, commit);
        return toShadowGate(scene, pull, commit);
      }
      const notice = stopNotice("gate-blocked", at, {
        reason: "findings-open",
        what: "The fixer answered every finding without changing the code, and some stay open.",
        why: `${String(open.length)} blocking finding(s) of this shadow run were deferred or cannot be fixed by an agent; only a person can accept that.`,
      });
      return stopWith(notice, "the round is finished and findings stay open");
    }
    return await endShadowRound(deps, scene, pull, commit, ended);
  } finally {
    await opened.release();
  }
}

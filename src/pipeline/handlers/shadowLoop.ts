/**
 * How the loop goes on in shadow mode after a commit that was not pushed:
 * review, fix, review, until a rule or a limit ends it. The code host never
 * sees these commits, so the loop ends before the stages that need it.
 */
import type { OutcomeWithFollowUps } from "../../core/followUps.js";
import type { NewJob, VerdictRecord } from "../../core/types.js";
import type { PullRequest } from "../../forge/types.js";
import { describeEffect, isDone, knownOf, markDone, standingRow } from "./effect.js";
import type { AgentStepDeps } from "./ports.js";
import { UNPUSHED_SOURCE } from "./reviewAtHead.js";
import { afterVerdict, sizeStop } from "./reviewPost.js";
import type { Scene } from "./reviewPost.js";
import { storedFindings } from "./reviewPrompt.js";
import { nextStageKind } from "./shared.js";

/**
 * The record that shadow mode finished the fix round of a head, keyed by that
 * head: `{ commit }`, where null is a commit that was too large to store.
 */
export const FIX_SHADOWED_EFFECT = "fix-shadowed";
/** The record that the loop of shadow mode ended at a commit, keyed by that commit. */
export const SHADOW_END_EFFECT = "shadow-loop-ended";

/**
 * A job about a commit of shadow mode. Its key names the commit, so it never
 * merges with an ordinary job or with one about another commit.
 */
function unpushedJob(
  kind: "run.internal-review" | "run.fixer",
  threadKey: string,
  remoteSha: string,
  commit: string,
): NewJob {
  return {
    kind,
    threadKey,
    dedupeKey: `${threadKey}:${kind}:unpushed:${commit}`,
    payload: { headSha: remoteSha, unpushedSha: commit },
  };
}

/** The job that reviews `commit`, which was built on the pull request's head `remoteSha`. */
export function unpushedReviewJob(threadKey: string, remoteSha: string, commit: string): NewJob {
  return unpushedJob("run.internal-review", threadKey, remoteSha, commit);
}

/** The job that answers the review of `commit`. */
export function unpushedFixJob(threadKey: string, remoteSha: string, commit: string): NewJob {
  return unpushedJob("run.fixer", threadKey, remoteSha, commit);
}

/** The newest review of a commit of shadow mode, or null. No gate may ask this. Pure. */
export function newestUnpushedAt(
  history: readonly VerdictRecord[],
  commit: string,
): VerdictRecord | null {
  const rows = history.filter((row) => row.source === UNPUSHED_SOURCE && row.headSha === commit);
  return rows.at(-1) ?? null;
}

/**
 * Records that the fix round of `head` ended in `commit`, so that a repeated
 * job can go on from there without another run.
 */
export async function recordShadowedFix(
  deps: AgentStepDeps,
  scene: Scene,
  head: string,
  commit: string | null,
): Promise<void> {
  const key = { threadKey: scene.threadKey, kind: FIX_SHADOWED_EFFECT, key: head, head };
  await markDone(deps.kit, knownOf(scene.scope.writes), key);
  await describeEffect(deps.kit, scene.scope, key, "shadowed", { commit });
}

/**
 * What a repeated fix job of `head` does: nothing when no round of shadow mode
 * finished there (null), else it goes on from the commit that round stored.
 */
export async function resumeShadowedFix(
  deps: AgentStepDeps,
  scene: Scene,
  pull: PullRequest,
  head: string,
): Promise<OutcomeWithFollowUps | null> {
  const key = { threadKey: scene.threadKey, kind: FIX_SHADOWED_EFFECT, key: head, head };
  if (!(await isDone(deps.kit, scene.scope, key))) return null;
  const commit = (await standingRow(deps.kit, scene.scope, key))?.detail?.["commit"];
  return {
    kind: "ignored",
    reason: "already-shadowed",
    summary: "shadow mode already ran the fix of this head",
    ...(typeof commit === "string"
      ? { followUps: (await afterShadowFix(deps, scene, pull, commit)).followUps ?? [] }
      : {}),
  };
}

/** What follows a stored fix: its review, or the end when no internal review is enabled. */
export async function afterShadowFix(
  deps: AgentStepDeps,
  scene: Scene,
  pull: PullRequest,
  commit: string,
): Promise<OutcomeWithFollowUps> {
  if (nextStageKind("fix", scene.settings.stages) !== "run.internal-review") {
    return endShadowLoop(deps, scene, pull, commit);
  }
  return {
    kind: "done",
    reason: "fix-shadowed",
    summary: "shadow mode: the fix passed every check and nothing was pushed or posted",
    followUps: [unpushedReviewJob(scene.threadKey, pull.headSha, commit)],
  };
}

/** What follows the review of a commit of shadow mode, by the same rule as for a real head. */
export async function afterShadowReview(
  deps: AgentStepDeps,
  scene: Scene,
  pull: PullRequest,
  review: Pick<VerdictRecord, "headSha" | "verdict" | "detail">,
): Promise<OutcomeWithFollowUps> {
  const { threadKey, settings } = scene;
  const verdict = review.verdict === "pass" ? "pass" : "changes";
  const findings = storedFindings(review);
  switch (afterVerdict(settings, verdict, findings).next) {
    case "fix":
      return {
        kind: "done",
        reason: "shadow-review-changes",
        summary: "shadow mode: the review of the stored fix asks for changes; nothing was posted",
        followUps: [unpushedFixJob(threadKey, pull.headSha, review.headSha)],
      };
    case "size":
      return sizeStop({ threadKey, head: pull.headSha }, findings);
    case "onward":
      return endShadowLoop(deps, scene, pull, review.headSha);
  }
}

/**
 * Ends the loop of shadow mode at `commit`.
 *
 * Invariants: one line is logged per commit, however often the job runs. It
 * names the stage a live run would go to next; that stage is not run and
 * nothing is recorded for it, because it cannot see the commit. So the end is
 * never a pass of the checks, of an external review or of the gate.
 */
export async function endShadowLoop(
  deps: AgentStepDeps,
  scene: Scene,
  pull: PullRequest,
  commit: string,
): Promise<OutcomeWithFollowUps> {
  const { ctx, scope, threadKey, settings } = scene;
  const next = nextStageKind("internal", settings.stages);
  const key = { threadKey, kind: SHADOW_END_EFFECT, key: commit, head: pull.headSha };
  if (!(await isDone(deps.kit, scope, key))) {
    await markDone(deps.kit, knownOf(scope.writes), key);
    ctx.log.event("shadow.loop-ended", { commit, head: pull.headSha, next });
  }
  return {
    kind: "done",
    reason: "shadow-loop-ended",
    summary: `shadow mode: the loop ends at ${commit.slice(0, 12)}; a live run would go on to ${next}, which cannot see a commit that was not pushed, so nothing is known about it`,
  };
}

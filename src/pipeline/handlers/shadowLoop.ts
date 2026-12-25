/**
 * How the loop goes on in shadow mode after a commit that was not pushed:
 * review, fix, review, until a rule or a limit ends it. The code host never
 * sees these commits, so the loop ends before the stages that need it.
 */
import type { OutcomeWithFollowUps } from "../../core/followUps.js";
import type { NewJob, VerdictRecord } from "../../core/types.js";
import type { PullRequest } from "../../forge/types.js";
import { isDone, markDone, SHADOW_FLAG, standingRow } from "./effect.js";
import type { Pushed } from "./fixPush.js";
import { gateDepsOf } from "./gateFacts.js";
import type { AgentStepDeps } from "./ports.js";
import { UNPUSHED_SOURCE } from "./reviewAtHead.js";
import { afterVerdict, sizeStop } from "./reviewPost.js";
import type { Scene } from "./reviewPost.js";
import { storedFindings } from "./reviewPrompt.js";
import { recordDecision } from "./shadowDecision.js";
import { nextStageKind, stopNotice, stopWith } from "./shared.js";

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
 * Records that the fix round of `head` ended in `commit` (null: too large to
 * store), so that a repeated job can go on from there without another run.
 *
 * Invariant: the mark and the commit are one write. A worker that dies here
 * leaves both or neither, never a finished round that names no commit.
 */
export async function recordShadowedFix(
  deps: AgentStepDeps,
  scene: Scene,
  head: string,
  commit: string | null,
): Promise<void> {
  const { effects } = deps.kit;
  const row = [scene.threadKey, FIX_SHADOWED_EFFECT, head] as const;
  // Reserved first only to bind the row to the head; a retried round replaces what an earlier one stored.
  await effects.reserve(...row, head);
  await effects.confirm(...row, { commit, [SHADOW_FLAG]: true });
}

/**
 * What a repeated fix job of `head` does: nothing when no round of shadow mode
 * finished there (null), else it goes on from the commit that round stored,
 * or ends in the notice that round ended in.
 *
 * Invariant: a finished round never ends in silence. One whose commit is not
 * on record is recorded as undecided, with one notice.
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
  const { ctx, scope, threadKey } = scene;
  if (commit === null) return shadowStop(scene, pull, TOO_LARGE);
  if (typeof commit !== "string") {
    const at = { deps: gateDepsOf(deps.kit), ctx, scope, threadKey, head: pull.headSha };
    const missing = { condition: "shadow-commit", reason: "commit-not-recorded" };
    await recordDecision(at, { outcome: "undecided", because: [missing] });
    return shadowStop(scene, pull, COMMIT_GONE);
  }
  return {
    kind: "ignored",
    reason: "already-shadowed",
    summary: "shadow mode already ran the fix of this head",
    followUps: (await afterShadowFix(deps, scene, pull, commit)).followUps ?? [],
  };
}

const TOO_LARGE = {
  reason: "shadow-commit-too-large",
  what: "The fix of this shadow run is too large to keep.",
  why: "In shadow mode a fix is stored in place of a push. This one exceeds the size limit, so nothing was stored and no later step can look at it.",
};
const COMMIT_GONE = {
  reason: "shadow-commit-gone",
  what: "The loop of this shadow run could not go on.",
  why: "In shadow mode a fix is stored in place of a push. The stored commit is gone or damaged, so no later step can look at it.",
};

/** Ends the loop of shadow mode in one notice about the head a person can see. */
function shadowStop(scene: Scene, pull: PullRequest, why: typeof TOO_LARGE): OutcomeWithFollowUps {
  const at = { threadKey: scene.threadKey, head: pull.headSha };
  return stopWith(stopNotice("fix-failed", at, why), `shadow mode: ${why.reason}`);
}

/** Records the round that started from `head` and says what follows: a review, the end, or one notice. */
export async function endShadowRound(
  deps: AgentStepDeps,
  scene: Scene,
  pull: PullRequest,
  head: string,
  round: Pick<Pushed, "newHead" | "kept">,
): Promise<OutcomeWithFollowUps> {
  const commit = round.kept === "too-large" ? null : round.newHead;
  await recordShadowedFix(deps, scene, head, commit);
  if (commit === null) return shadowStop(scene, pull, TOO_LARGE);
  return afterShadowFix(deps, scene, pull, commit);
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
    await markDone(deps.kit, scope, key);
    ctx.log.event("shadow.loop-ended", { commit, head: pull.headSha, next });
  }
  return {
    kind: "done",
    reason: "shadow-loop-ended",
    summary: `shadow mode: the loop ends at ${commit.slice(0, 12)}; a live run would go on to ${next}, which cannot see a commit that was not pushed, so nothing is known about it`,
  };
}

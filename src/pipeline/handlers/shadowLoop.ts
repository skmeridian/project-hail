/**
 * How the loop goes on in shadow mode after a commit that was not pushed:
 * review, fix, review, until a rule or a limit ends it or the gate decides.
 * The code host never sees these commits.
 */
import type { OutcomeWithFollowUps } from "../../core/followUps.js";
import type { NewJob, VerdictRecord } from "../../core/types.js";
import type { PullRequest } from "../../forge/types.js";
import type { Scope } from "./common.js";
import type { HandlerDeps } from "./deps.js";
import {
  isDone,
  markDone,
  recordFact,
  recordShadow,
  SHADOW_FLAG,
  shadowText,
  standingRow,
} from "./effect.js";
import { WOULD_RESOLVE_EFFECT } from "./fixAfter.js";
import type { Pushed } from "./fixPush.js";
import { gateDepsOf } from "./gateFacts.js";
import type { AgentStepDeps } from "./ports.js";
import { UNPUSHED_SOURCE } from "./reviewAtHead.js";
import { countsOnBase } from "./reviewedBase.js";
import { afterVerdict, personStop } from "./reviewPost.js";
import type { Scene } from "./reviewPost.js";
import { storedFindings } from "./reviewPrompt.js";
import { recordDecision } from "./shadowDecision.js";
import { nextStageKind, stopNotice, stopWith } from "./shared.js";

/**
 * The record that shadow mode finished the fix round of a head, keyed by that
 * head: `{ commit }`, where null is a commit that was too large to store.
 */
export const FIX_SHADOWED_EFFECT = "fix-shadowed";

/** The effect row with the fixer's summary of a round on a commit of shadow mode. Keyed by the commit it started from. */
export const SHADOW_FIX_SUMMARY_EFFECT = "shadow-fix-summary";
/** The record that a person's instruction covers every blocking finding of a commit, keyed by that commit. */
const SHADOW_ACCEPTED_EFFECT = "shadow-accepted";
/** What the secret scan of the whole change found at a commit, keyed by that commit: `{ outcome }`. */
const SHADOW_SCAN_EFFECT = "shadow-scan";

/**
 * A job about a commit of shadow mode. Its key names the commit, so it never
 * merges with an ordinary job or with one about another commit.
 */
export function unpushedJob(
  kind: "run.internal-review" | "run.fixer" | "run.scan" | "run.merge",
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

/**
 * The newest review of a commit of shadow mode while the pull request points
 * at `branch`, or null. No gate may ask this. The diff of such a commit is not
 * on the code host, so only the branch can match. Pure.
 */
export function newestUnpushedAt(
  history: readonly VerdictRecord[],
  commit: string,
  branch: string,
): VerdictRecord | null {
  const present = { branch, diff: null };
  const rows = history.filter(
    (row) => row.source === UNPUSHED_SOURCE && row.headSha === commit && countsOnBase(row, present),
  );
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
    followUps: afterShadowFix(scene, pull, commit).followUps ?? [],
  };
}

const TOO_LARGE = {
  reason: "shadow-commit-too-large",
  what: "The fix of this shadow run is too large to keep.",
  why: "In shadow mode a fix is stored in place of a push. This one exceeds the size limit, so nothing was stored and no later step can look at it.",
};
export const COMMIT_GONE = {
  reason: "shadow-commit-gone",
  what: "The loop of this shadow run could not go on.",
  why: "In shadow mode a fix is stored in place of a push. The stored commit is gone or damaged, so no later step can look at it.",
};

/** Ends the loop of shadow mode in one notice about the head a person can see. */
export function shadowStop(
  scene: Pick<Scene, "scope" | "threadKey">,
  pull: PullRequest,
  why: typeof TOO_LARGE,
): OutcomeWithFollowUps {
  const { threadKey, scope } = scene;
  const at = { threadKey, head: pull.headSha, retryTag: scope.settings.tags.retry };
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
  return afterShadowFix(scene, pull, commit);
}

/** What follows a stored fix: its review, or the end when no internal review is enabled. */
export function afterShadowFix(
  scene: Scene,
  pull: PullRequest,
  commit: string,
): OutcomeWithFollowUps {
  if (nextStageKind("fix", scene.settings.stages) !== "run.internal-review") {
    return toShadowGate(scene, pull, commit);
  }
  return {
    kind: "done",
    reason: "fix-shadowed",
    summary: "shadow mode: the fix passed every check and nothing was pushed or posted",
    followUps: [unpushedReviewJob(scene.threadKey, pull.headSha, commit)],
  };
}

/** What follows the review of a commit of shadow mode, by the same rule as for a real head. */
export function afterShadowReview(
  scene: Scene,
  pull: PullRequest,
  review: Pick<VerdictRecord, "headSha" | "verdict" | "detail">,
): OutcomeWithFollowUps {
  const { threadKey, settings } = scene;
  const verdict = review.verdict === "pass" ? "pass" : "changes";
  const findings = storedFindings(review);
  const { next } = afterVerdict(settings, verdict, findings);
  switch (next) {
    case "fix":
      return {
        kind: "done",
        reason: "shadow-review-changes",
        summary: "shadow mode: the review of the stored fix asks for changes; nothing was posted",
        followUps: [unpushedFixJob(threadKey, pull.headSha, review.headSha)],
      };
    case "size":
    case "superseded":
      return personStop(
        next,
        { threadKey, head: pull.headSha, retryTag: settings.retryTag },
        findings,
        scene.scope.settings.tags.review,
      );
    case "onward":
      return toShadowGate(scene, pull, review.headSha);
  }
}

/**
 * Hands `commit` to the merge gate, which decides what a live run would have
 * done and records it. The external review is not asked in between: it cannot
 * see the commit, and the decision names who would have been asked.
 */
export function toShadowGate(
  scene: Pick<Scene, "threadKey">,
  pull: PullRequest,
  commit: string,
): OutcomeWithFollowUps {
  return {
    kind: "done",
    reason: "shadow-to-gate",
    summary:
      "shadow mode: the review asks for nothing more; the gate says what a live run would do",
    followUps: [unpushedJob("run.merge", scene.threadKey, pull.headSha, commit)],
  };
}

type Ledger = Pick<Scene, "scope" | "threadKey">;
const rowAt = (
  { threadKey }: Pick<Ledger, "threadKey">,
  kind: string,
  key: string,
  head = key,
) => ({
  ...{ threadKey, kind, key, head },
});

/**
 * Keeps what the fixer said about `commit`. A live run would have posted it.
 * Here nothing can be posted about a commit that nobody can see, not even as
 * a write that is held back, so it has a row of its own.
 */
export async function keepFixSummary(
  deps: AgentStepDeps,
  scene: Scene,
  commit: string,
  summary: string,
): Promise<void> {
  const row = rowAt(scene, SHADOW_FIX_SUMMARY_EFFECT, commit);
  await recordShadow(deps.kit, row, shadowText(summary));
}

/** Records that every blocking finding of the review of `commit` was declined on a trusted instruction. */
export async function markAccepted(deps: AgentStepDeps, scene: Scene, commit: string) {
  await markDone(deps.kit, scene.scope, rowAt(scene, SHADOW_ACCEPTED_EFFECT, commit));
}

/** Whether {@link markAccepted} recorded `commit`. */
export function acceptedAt(
  deps: HandlerDeps,
  scope: Scope,
  threadKey: string,
  commit: string,
): Promise<boolean> {
  return isDone(deps, scope, rowAt({ threadKey }, SHADOW_ACCEPTED_EFFECT, commit));
}

/**
 * Scans the whole change up to `commit` for credentials and keeps the answer
 * for the gate, which has no checkout. A repository without a fixer has no
 * such scan, and then the gate says that none was run.
 */
export async function recordUnpushedScan(
  deps: AgentStepDeps,
  scene: Scene,
  commit: string,
  diff: string,
): Promise<void> {
  const fix = deps.fixSettingsFor(scene.scope.repo);
  if (fix === null) return;
  const outcome = fix.scanPush(diff).push ? "clean" : "blocked";
  await recordFact(deps.kit, scene.scope, rowAt(scene, SHADOW_SCAN_EFFECT, commit), { outcome });
}

/** The answer of {@link recordUnpushedScan}, or null when none is on record. */
export async function unpushedScan(
  deps: HandlerDeps,
  scope: Scope,
  threadKey: string,
  commit: string,
): Promise<"clean" | "blocked" | null> {
  const row = await standingRow(deps, scope, rowAt({ threadKey }, SHADOW_SCAN_EFFECT, commit));
  const outcome = row?.detail?.["outcome"];
  return outcome === "clean" || outcome === "blocked" ? outcome : null;
}

/** The commit that the fix round of the pushed head `head` ended in, or null. */
export async function firstShadowCommit(
  deps: HandlerDeps,
  scope: Scope,
  threadKey: string,
  head: string,
): Promise<string | null> {
  const row = await standingRow(deps, scope, rowAt({ threadKey }, FIX_SHADOWED_EFFECT, head));
  const commit = row?.detail?.["commit"];
  return typeof commit === "string" ? commit : null;
}

/**
 * Whether a live run would have resolved the thread itself after the fix that
 * ended in `commit`. Recorded by `answerThreads` only for a thread that Hail
 * may resolve and whose claim held.
 */
export function wouldResolve(
  deps: HandlerDeps,
  scope: Scope,
  threadKey: string,
  commit: string,
  thread: string,
): Promise<boolean> {
  return isDone(
    deps,
    scope,
    rowAt({ threadKey }, WOULD_RESOLVE_EFFECT, `${commit}:${thread}`, commit),
  );
}

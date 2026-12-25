/**
 * What an internal review looks at: the pull request at its head, or in
 * shadow mode a commit Hail made and nobody received.
 */
import type { OutcomeWithFollowUps } from "../../core/followUps.js";
import type { NewJob, VerdictRecord } from "../../core/types.js";
import type { ChangedFile, PullRequest } from "../../forge/types.js";
import { writeModeOf } from "../../forge/writeGuard.js";
import type { AgentStepDeps, Checkout } from "./ports.js";
import { UNPUSHED_SOURCE } from "./reviewAtHead.js";
import type { Scene } from "./reviewPost.js";
import { stopNotice, stopWith } from "./shared.js";
import { firstStage, stepJob } from "./stages.js";

/** The commit under review and where its material comes from. */
export interface ReviewSubject {
  /** The commit the verdict will name. */
  readonly headSha: string;
  /** True for a commit of shadow mode: it is not on the code host. */
  readonly unpushed: boolean;
  files(): Promise<readonly ChangedFile[]>;
  diff(): Promise<string>;
  /** The checkout of `headSha`. `release` may be called more than once. */
  checkout(): Promise<Checkout>;
  /** Gives back what the subject holds. Idempotent. */
  close(): Promise<void>;
}

const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

/**
 * The job that reviews a commit of shadow mode. Its key is not that of an
 * ordinary review, so the two never merge into one payload.
 */
export function unpushedReviewJob(threadKey: string, remoteSha: string, commit: string): NewJob {
  return {
    kind: "run.internal-review",
    threadKey,
    dedupeKey: `${threadKey}:run.internal-review:unpushed`,
    payload: { headSha: remoteSha, unpushedSha: commit },
  };
}

/** True while `pull` is still what a commit of shadow mode was built on, and nothing may be sent. */
export function stillUnpushed(scene: Scene, pull: PullRequest, remoteSha: unknown): boolean {
  const { host, repo } = scene.scope;
  return writeModeOf(host, repo) === "shadow" && pull.headSha === remoteSha;
}

/** The ending of a job whose commit was left behind: the pull request itself is planned again. */
export function leftBehind(scene: Scene, pull: PullRequest): OutcomeWithFollowUps {
  scene.ctx.log.event("review.discarded", { reason: "unpushed-left", head: pull.headSha });
  return {
    kind: "superseded",
    reason: "unpushed-left",
    summary: "the pull request moved on or went live; the commit of shadow mode was not used",
    followUps: [stepJob(firstStage(scene.settings.stages), scene.threadKey, pull.headSha)],
  };
}

/**
 * Opens what the job names.
 *
 * Invariants:
 * - Without `unpushedSha` in the payload the subject is the pull request at
 *   the head that was just read; the payload is not trusted for it.
 * - A commit of shadow mode is opened only in shadow mode, while the head it
 *   was built on is still the pull request's head.
 * - When that commit is gone or damaged there is one notice. No other commit
 *   is reviewed in its place and no fix is repeated.
 */
export async function openSubject(
  deps: AgentStepDeps,
  scene: Scene,
  pull: PullRequest,
  history: readonly VerdictRecord[],
): Promise<ReviewSubject | OutcomeWithFollowUps> {
  const { ctx, scope, threadKey } = scene;
  const { payload } = ctx.job;
  const request = {
    ...{ pull, headSha: pull.headSha, threadKey },
    ...{ jobId: ctx.job.id, profile: "read-only" as const, signal: ctx.signal },
  };
  const commit = payload["unpushedSha"];
  if (commit === undefined) {
    const { prs } = scope.host;
    return {
      ...{ headSha: pull.headSha, unpushed: false },
      files: () => prs.files(scope.pr),
      diff: () => prs.diff(scope.pr),
      checkout: () => deps.checkouts.acquire(request),
      close: () => Promise.resolve(),
    };
  }
  if (!stillUnpushed(scene, pull, payload["headSha"])) return leftBehind(scene, pull);
  const known = typeof commit === "string" && FULL_SHA.test(commit) ? commit : null;
  if (known !== null) {
    if (history.some((row) => row.source === UNPUSHED_SOURCE && row.headSha === known)) {
      const summary = "the commit of shadow mode has its review";
      return { kind: "done", reason: "already-reviewed", summary };
    }
    const opened = await deps.unpushedCheckouts.acquire({ ...request, commitSha: known });
    if (opened !== null) {
      return {
        ...{ headSha: known, unpushed: true },
        files: () => Promise.resolve(opened.files),
        diff: () => Promise.resolve(opened.diff),
        checkout: () => Promise.resolve(opened),
        close: () => opened.release(),
      };
    }
  }
  ctx.log.event("review.unpushed-gone", { head: pull.headSha });
  const notice = stopNotice(
    "review-unusable",
    { threadKey, head: pull.headSha },
    {
      reason: "shadow-commit-gone",
      what: "The review of the fix from this shadow run did not happen.",
      why: "In shadow mode a fix is stored in place of a push. The stored commit is gone or damaged, so there is nothing to review.",
    },
  );
  return stopWith(notice, "the commit of shadow mode is gone; nothing was reviewed");
}

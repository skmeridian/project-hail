/**
 * What an internal review looks at: the pull request at its head, or in
 * shadow mode a commit Hail made and nobody received.
 */
import type { OutcomeWithFollowUps } from "../../core/followUps.js";
import type { VerdictRecord } from "../../core/types.js";
import type { ChangedFile, PullRequest } from "../../forge/types.js";
import { writeModeOf } from "../../forge/writeGuard.js";
import { isFullCommitId } from "../../util/commitId.js";
import type { StagePolicy } from "./deps.js";
import type {
  AgentStepDeps,
  Checkout,
  UnpushedCheckout,
  UnpushedCheckoutRequest,
} from "./ports.js";
import type { Scene } from "./reviewPost.js";
import { afterShadowReview, newestUnpushedAt, recordUnpushedScan } from "./shadowLoop.js";
import { stopNotice, stopWith } from "./shared.js";
import { isAnswered } from "./stillNeeded.js";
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

/** What a job about a commit of shadow mode needs to know. Every step has it, with agent settings or without. */
export type UnpushedScene = Pick<Scene, "ctx" | "scope" | "threadKey"> & {
  readonly settings: { readonly stages: StagePolicy };
};

/** True while `pull` is still what a commit of shadow mode was built on, and nothing may be sent. */
export function stillUnpushed(
  scene: UnpushedScene,
  pull: PullRequest,
  remoteSha: unknown,
): boolean {
  const { host, repo } = scene.scope;
  return writeModeOf(host, repo) === "shadow" && pull.headSha === remoteSha;
}

/** The ending of a job whose commit was left behind: the pull request itself is planned again. */
export function leftBehind(scene: UnpushedScene, pull: PullRequest): OutcomeWithFollowUps {
  scene.ctx.log.event("review.discarded", { reason: "unpushed-left", head: pull.headSha });
  return {
    kind: "superseded",
    reason: "unpushed-left",
    summary: "the pull request moved on or went live; the commit of shadow mode was not used",
    followUps: [stepJob(firstStage(scene.settings.stages), scene.threadKey, pull.headSha)],
  };
}

/**
 * The commit of shadow mode a job names, null for an ordinary job, or the
 * ending when the pull request left that commit behind. A malformed id is
 * the empty string, which names no commit.
 */
export function unpushedCommitOf(
  scene: UnpushedScene,
  pull: PullRequest,
): string | null | OutcomeWithFollowUps {
  const { payload } = scene.ctx.job;
  const commit = payload["unpushedSha"];
  if (commit === undefined) return null;
  if (!stillUnpushed(scene, pull, payload["headSha"])) return leftBehind(scene, pull);
  return typeof commit === "string" && isFullCommitId(commit) ? commit : "";
}

/**
 * Opens a commit of shadow mode through `acquire`.
 *
 * Invariant: when the commit is gone or damaged there is one notice. No other
 * commit is used in its place and no fix is repeated.
 */
export async function openUnpushed<C extends UnpushedCheckout>(
  scene: Scene,
  pull: PullRequest,
  commit: string,
  profile: UnpushedCheckoutRequest["profile"],
  acquire: (request: UnpushedCheckoutRequest) => Promise<C | null>,
): Promise<C | OutcomeWithFollowUps> {
  const { ctx, threadKey } = scene;
  const opened =
    commit === ""
      ? null
      : await acquire({
          ...{ pull, headSha: pull.headSha, commitSha: commit, threadKey, profile },
          ...{ jobId: ctx.job.id, signal: ctx.signal },
          onActivity: () => {
            ctx.activity();
          },
        });
  if (opened !== null) return opened;
  ctx.log.event("shadow.commit-gone", { head: pull.headSha });
  const notice = stopNotice(
    profile === "read-only" ? "review-unusable" : "fix-failed",
    { threadKey, head: pull.headSha, retryTag: scene.scope.settings.tags.retry },
    {
      reason: "shadow-commit-gone",
      what: "The loop of this shadow run could not go on.",
      why: "In shadow mode a fix is stored in place of a push. The stored commit is gone or damaged, so no later step can look at it.",
    },
  );
  return stopWith(notice, "the commit of shadow mode is gone; the loop ends");
}

/**
 * Opens what a review job names.
 *
 * Invariants:
 * - Without `unpushedSha` in the payload the subject is the pull request at
 *   the head that was just read; the payload is not trusted for it.
 * - A commit of shadow mode is opened only in shadow mode, while the head it
 *   was built on is still the pull request's head, and only when it has no
 *   review yet. With one, the loop goes on from that review, unless a person
 *   has answered it (`isAnswered`).
 */
export async function openSubject(
  deps: AgentStepDeps,
  scene: Scene,
  pull: PullRequest,
  history: readonly VerdictRecord[],
): Promise<ReviewSubject | OutcomeWithFollowUps> {
  const { ctx, scope, threadKey } = scene;
  const commit = unpushedCommitOf(scene, pull);
  if (commit === null) {
    const { prs } = scope.host;
    return {
      ...{ headSha: pull.headSha, unpushed: false },
      files: () => prs.files(scope.pr),
      diff: () => prs.diff(scope.pr),
      checkout: () =>
        deps.checkouts.acquire({
          ...{ pull, headSha: pull.headSha, threadKey, jobId: ctx.job.id },
          ...{ profile: "read-only", signal: ctx.signal },
        }),
      close: () => Promise.resolve(),
    };
  }
  if (typeof commit === "object") return commit;
  const known = newestUnpushedAt(history, commit, pull.baseBranch);
  if (known !== null && !(await isAnswered(deps.kit, scope, threadKey, known))) {
    return afterShadowReview(scene, pull, known);
  }
  const opened = await openUnpushed(scene, pull, commit, "read-only", (request) =>
    deps.unpushedCheckouts.acquire(request),
  );
  if ("kind" in opened) return opened;
  try {
    await recordUnpushedScan(deps, scene, commit, opened.diff);
  } catch (error) {
    await opened.release();
    throw error;
  }
  return {
    ...{ headSha: commit, unpushed: true },
    files: () => Promise.resolve(opened.files),
    diff: () => Promise.resolve(opened.diff),
    checkout: () => Promise.resolve(opened),
    close: () => opened.release(),
  };
}

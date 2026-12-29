import { HostError } from "../types.js";
import type { Actor, ChangedFile, CheckConclusion, CheckStatus, Comment } from "../types.js";
import type { CheckAnnotation, MergeMethod, PrRef, RepoRef } from "../types.js";
import type { Review, ReviewDismissal } from "../types.js";
import { at, isRecord, optBool, optInt, optSha, optString } from "./json.js";
import { reqArray, reqInt, reqSha, reqString, withoutUndefined } from "./json.js";
import type { GitHubCheckRun, GitHubPullRequest } from "./types.js";

/**
 * Pure mappers from GitHub's JSON to Hail's domain types. No IO. Every
 * mapper either produces a complete value or throws `validation`; none fills
 * a gap with a default that could be mistaken for an answer.
 */

const WHAT = "GitHub response";

/** The login GitHub shows for content whose author account no longer exists. */
export const GHOST_LOGIN = "ghost";

/**
 * The account id of github.com's placeholder for deleted accounts. It is told
 * by its id, because a login proves nothing. Another GitHub instance may use
 * another id; there the placeholder is an ordinary account without a role.
 */
const GHOST_ID = 10137;

/**
 * A REST `user` object, with its stable account id. A deleted account, sent
 * as null or as GitHub's placeholder, becomes the ghost account.
 *
 * Invariant: the ghost account has no id, so two deleted accounts are never
 * taken for one person and no rule about an account id matches it.
 */
export function restActor(user: unknown): Actor {
  if (!isRecord(user)) return { login: GHOST_LOGIN };
  const id = optInt(user, "id", WHAT);
  if (id === GHOST_ID) return { login: GHOST_LOGIN };
  return withoutUndefined<Actor>({
    login: reqString(user, "login", WHAT),
    id: id === undefined ? undefined : String(id),
    isBot: user["type"] === "Bot",
  });
}

/**
 * The GraphQL selection {@link graphqlActor} expects on an `Actor`. The
 * interface itself has no id, so each account type is asked for its own.
 */
export const ACTOR_FIELDS = `__typename login
  ... on User { databaseId } ... on Bot { databaseId }
  ... on Organization { databaseId } ... on Mannequin { databaseId }`;

/**
 * A GraphQL `Actor` selected with {@link ACTOR_FIELDS}, or null when absent
 * or GitHub's placeholder for a deleted account.
 * `databaseId` is the same account id REST reports as `id`.
 *
 * GraphQL reports an App account as `name` while REST and webhooks report
 * `name[bot]`. The suffix is restored here so one account has one spelling
 * everywhere; an allowlist or a self-check that saw two spellings would
 * treat one account as two.
 */
export function graphqlActor(node: unknown): Actor | null {
  if (!isRecord(node)) return null;
  const login = reqString(node, "login", WHAT);
  const isBot = node["__typename"] === "Bot";
  const id = optInt(node, "databaseId", WHAT);
  if (id === GHOST_ID) return null;
  return withoutUndefined<Actor>({
    login: isBot && !login.endsWith("[bot]") ? `${login}[bot]` : login,
    id: id === undefined ? undefined : String(id),
    isBot,
  });
}

function mergeMethod(value: string): MergeMethod {
  const lower = value.toLowerCase();
  if (lower === "merge" || lower === "squash" || lower === "rebase") return lower;
  throw new HostError("validation", `${WHAT}: unknown merge method`);
}

/** A REST pull request (single or list item). */
export function mapPullRequest(json: unknown, repo: RepoRef): GitHubPullRequest {
  const number = reqInt(json, "number", WHAT);
  const mergedAt = optString(json, "merged_at", WHAT);
  const merged = mergedAt !== undefined;
  const headRepo = optString(json, "head.repo.full_name", WHAT);
  const baseRepo = reqString(json, "base.repo.full_name", WHAT);
  const headId = optInt(json, "head.repo.id", WHAT);
  const autoMerge = at(json, "auto_merge");
  const reviewers = at(json, "requested_reviewers");
  // The id of the repository that has the name now: what the lease is checked against.
  const repoId = optInt(json, "base.repo.id", WHAT);
  const ref: PrRef = {
    repo: repoId === undefined ? repo : { ...repo, id: String(repoId) },
    number,
  };
  return withoutUndefined<GitHubPullRequest>({
    ref,
    hostId: reqString(json, "node_id", WHAT),
    state: merged ? "merged" : reqString(json, "state", WHAT) === "open" ? "open" : "closed",
    draft: optBool(json, "draft", WHAT) ?? false,
    title: reqString(json, "title", WHAT),
    body: optString(json, "body", WHAT) ?? "",
    author: restActor(at(json, "user")),
    headBranch: reqString(json, "head.ref", WHAT),
    headSha: reqSha(json, "head.sha", WHAT),
    // A deleted head repository can only have been a fork.
    headIsFork:
      headRepo === undefined ||
      // A name can pass to another repository; the id cannot.
      (headId !== undefined && repoId !== undefined
        ? headId !== repoId
        : headRepo.toLowerCase() !== baseRepo.toLowerCase()),
    baseBranch: reqString(json, "base.ref", WHAT),
    labels: reqArray(json, "labels", WHAT).map((label) => reqString(label, "name", WHAT)),
    requestedReviewers: Array.isArray(reviewers) ? reviewers.map(restActor) : [],
    updatedAt: reqString(json, "updated_at", WHAT),
    mergedAt,
    // Not in this answer since the API version 2026-03-10. Only the answer to a merge names it.
    mergeCommit: undefined,
    url: reqString(json, "html_url", WHAT),
    autoMerge: isRecord(autoMerge),
    autoMergeMethod: isRecord(autoMerge)
      ? mergeMethod(reqString(autoMerge, "merge_method", WHAT))
      : undefined,
    maintainerCanModify: optBool(json, "maintainer_can_modify", WHAT),
    // Neither is in the REST answer. `editHistory.bodyHistory` reads the editor when it is needed.
    inMergeQueue: undefined,
    bodyLastEditor: undefined,
  });
}

/** One entry of "List pull requests files". */
export function mapChangedFile(json: unknown): ChangedFile {
  const status = reqString(json, "status", WHAT);
  const known = ["added", "modified", "removed", "renamed", "copied"] as const;
  return withoutUndefined<ChangedFile>({
    path: reqString(json, "filename", WHAT),
    status: known.find((value) => value === status) ?? "other",
    previousPath: optString(json, "previous_filename", WHAT),
    patch: optString(json, "patch", WHAT),
  });
}

/**
 * A REST issue comment. REST reports neither whether a comment was edited nor
 * by whom, so `edited` and `lastEditor` stay absent and the shared rule falls
 * back to the timestamps. See {@link mapGraphqlComment}.
 */
export function mapRestComment(json: unknown): Comment {
  return withoutUndefined<Comment>({
    id: String(reqInt(json, "id", WHAT)),
    author: restActor(at(json, "user")),
    body: optString(json, "body", WHAT) ?? "",
    createdAt: reqString(json, "created_at", WHAT),
    updatedAt: optString(json, "updated_at", WHAT),
    edited: undefined,
    lastEditor: undefined,
    minimized: undefined,
  });
}

/** The GraphQL selection {@link mapGraphqlComment} expects on an `IssueComment`. */
export const COMMENT_FIELDS = `fullDatabaseId databaseId body createdAt updatedAt lastEditedAt isMinimized
  author { ${ACTOR_FIELDS} } editor { ${ACTOR_FIELDS} }`;

/**
 * A GraphQL `IssueComment` selected with {@link COMMENT_FIELDS}.
 *
 * The edit state is reported on its own, never through the editor: `edited`
 * is true when GitHub records an edit time or names an editor, and
 * `lastEditor` is the named editor or null. An edit by an account that has
 * since been deleted is therefore `edited: true, lastEditor: null`, which is
 * not the same as a comment nobody edited and can never count as a command.
 */
export function mapGraphqlComment(node: unknown): Comment {
  // `fullDatabaseId` is a BigInt sent as a string; `databaseId` is a 32-bit
  // integer that newer comment ids no longer fit.
  const full = at(node, "fullDatabaseId");
  const id =
    typeof full === "string" && /^[0-9]+$/u.test(full)
      ? full
      : String(reqInt(node, "databaseId", WHAT));
  const editor = graphqlActor(at(node, "editor"));
  return {
    id,
    author: graphqlActor(at(node, "author")) ?? { login: GHOST_LOGIN },
    body: reqString(node, "body", WHAT),
    createdAt: reqString(node, "createdAt", WHAT),
    updatedAt: reqString(node, "updatedAt", WHAT),
    // Asked of the field itself: a deleted editor has no account and still edited.
    edited: isRecord(at(node, "editor")) || optString(node, "lastEditedAt", WHAT) !== undefined,
    lastEditor: editor,
    minimized: at(node, "isMinimized") === true,
  };
}

const REVIEW_STATES = [
  "approved",
  "changes_requested",
  "commented",
  "dismissed",
  "pending",
] as const;

/** A review state in either API's spelling. An unknown state is an error, never a guess. */
export function reviewState(value: string): Review["state"] {
  const lower = value.toLowerCase();
  const state = REVIEW_STATES.find((known) => known === lower);
  if (state === undefined) throw new HostError("validation", `${WHAT}: unknown review state`);
  return state;
}

/** A REST pull request review. */
export function mapReview(json: unknown): Review {
  return withoutUndefined<Review>({
    id: String(reqInt(json, "id", WHAT)),
    author: restActor(at(json, "user")),
    state: reviewState(reqString(json, "state", WHAT)),
    body: optString(json, "body", WHAT) ?? "",
    commit: optSha(json, "commit_id", WHAT),
    // A pending review has not been submitted and carries no time.
    submittedAt: optString(json, "submitted_at", WHAT) ?? "",
  });
}

/** The accounts GitHub matches to a commit's author and committer. One it cannot match is left out. */
export function commitAccounts(json: unknown): string[] {
  const ids = ["author", "committer"].flatMap((role) => {
    const user = at(json, role);
    const id = isRecord(user) ? optInt(user, "id", WHAT) : undefined;
    return id === undefined ? [] : [String(id)];
  });
  return [...new Set(ids)];
}

/**
 * Maps a `review_dismissed` event. A `dismissal_commit_id` means a new commit
 * made the review stale; the actor is then whoever pushed, not a decision.
 */
export function mapDismissal(json: unknown): ReviewDismissal {
  const state = optString(json, "dismissed_review.state", WHAT)?.toLowerCase();
  const actor = at(json, "actor");
  const id = at(json, "dismissed_review.review_id");
  return {
    // Documented as text, sent as a number.
    reviewId:
      typeof id === "string" ? id : String(reqInt(json, "dismissed_review.review_id", WHAT)),
    by: isRecord(actor) ? restActor(actor) : null,
    previous:
      state === "approved" || state === "changes_requested" || state === "commented" ? state : null,
    stale: optString(json, "dismissed_review.dismissal_commit_id", WHAT) !== undefined,
  };
}

/** Maps the status of a check run or workflow run. */
export function checkStatus(value: string): CheckStatus {
  if (value === "completed") return "completed";
  if (value === "in_progress") return "in_progress";
  // queued, waiting, requested, pending: accepted but not started.
  return "queued";
}

/**
 * Whether a run that is not finished stands before a protection rule of its
 * environment (`waiting`). That is an approval as a rule; a timer or an app
 * can stand there too, and GitHub does not say which.
 */
const awaitsPerson = (status: string): true | undefined =>
  status === "waiting" ? true : undefined;

const CONCLUSIONS = [
  "success",
  "failure",
  "cancelled",
  "skipped",
  "timed_out",
  "neutral",
  "action_required",
] as const;

/** Maps the conclusion of a check run or workflow run; anything not known is `unknown`, never success. */
export function conclusion(value: string | undefined): CheckConclusion {
  // A run that failed to start is a failure, not an unknown.
  if (value === "startup_failure") return "failure";
  // `stale`, a missing conclusion and anything new are all "unknown", which is never success.
  return CONCLUSIONS.find((known) => known === value) ?? "unknown";
}

/** The slug of the App every GitHub Actions workflow reports through. */
export const ACTIONS_APP_SLUG = "github-actions";

/** The workflow run behind a check run, when there is one. */
export interface WorkflowOrigin {
  readonly path?: string;
  readonly runAttempt?: number;
}

/**
 * The stable producer id of a check run. A GitHub Actions check is bound to
 * its workflow file as well as to the App, because all workflows share one
 * App; when the workflow is not known the id is withheld, so the check
 * cannot stand in for a bound one.
 */
export function checkSourceId(
  appId: number | undefined,
  slug: string | undefined,
  workflow: WorkflowOrigin | undefined,
): string | undefined {
  if (appId === undefined) return undefined;
  if (workflow === undefined && slug !== ACTIONS_APP_SLUG) return `app:${String(appId)}`;
  const path = workflow?.path;
  return path === undefined || path === "" ? undefined : `app:${String(appId)}:workflow:${path}`;
}

/**
 * A REST check run. `workflow` is the workflow run of its check suite, when
 * the caller found one; it supplies the workflow path and the run attempt.
 */
export function mapCheckRun(json: unknown, workflow?: WorkflowOrigin): GitHubCheckRun {
  const said = reqString(json, "status", WHAT);
  const status = checkStatus(said);
  const appId = optInt(json, "app.id", WHAT);
  const slug = optString(json, "app.slug", WHAT);
  const suite = optInt(json, "check_suite.id", WHAT);
  return withoutUndefined<GitHubCheckRun>({
    name: reqString(json, "name", WHAT),
    status,
    awaitsPerson: awaitsPerson(said),
    conclusion:
      status === "completed" ? conclusion(optString(json, "conclusion", WHAT)) : undefined,
    source: slug,
    pipelineId: suite === undefined ? undefined : String(suite),
    annotationsId: String(reqInt(json, "id", WHAT)),
    url: optString(json, "html_url", WHAT) ?? optString(json, "details_url", WHAT),
    title: optString(json, "output.title", WHAT),
    completedAt: optString(json, "completed_at", WHAT),
    headSha: reqSha(json, "head_sha", WHAT),
    origin: "check-run",
    sourceId: checkSourceId(appId, slug, workflow),
    workflowPath: workflow?.path,
    workflowMatchesBase: undefined,
    createdAt: undefined,
    startedAt: optString(json, "started_at", WHAT),
    runAttempt: workflow?.runAttempt,
    required: undefined,
  });
}

const ANNOTATION_LEVELS = ["failure", "warning", "notice"] as const;

/** One entry of "List check run annotations". A level GitHub adds later is `unknown`. */
export function mapAnnotation(json: unknown): CheckAnnotation {
  const level = optString(json, "annotation_level", WHAT);
  return withoutUndefined<CheckAnnotation>({
    path: reqString(json, "path", WHAT),
    line: optInt(json, "start_line", WHAT),
    level: ANNOTATION_LEVELS.find((known) => known === level) ?? "unknown",
    title: optString(json, "title", WHAT),
    message: optString(json, "message", WHAT),
  });
}

/** One entry of "List commit statuses for a reference", for the commit it was listed at. */
export function mapCommitStatus(json: unknown, headSha: string): GitHubCheckRun {
  const state = reqString(json, "state", WHAT);
  const pending = state === "pending";
  const updatedAt = optString(json, "updated_at", WHAT);
  const creator = optInt(json, "creator.id", WHAT);
  return withoutUndefined<GitHubCheckRun>({
    name: reqString(json, "context", WHAT),
    status: pending ? "in_progress" : "completed",
    // `error` means the reporter itself failed; neither it nor an unknown state is success.
    conclusion: pending
      ? undefined
      : state === "success"
        ? "success"
        : state === "failure" || state === "error"
          ? "failure"
          : "unknown",
    source: optString(json, "creator.login", WHAT),
    pipelineId: undefined,
    annotationsId: undefined,
    url: optString(json, "target_url", WHAT),
    completedAt: pending ? undefined : updatedAt,
    headSha,
    origin: "status",
    // A status has no App; the account that posted it is its stable producer.
    sourceId: creator === undefined ? undefined : `user:${String(creator)}`,
    workflowPath: undefined,
    workflowMatchesBase: undefined,
    createdAt: optString(json, "created_at", WHAT),
    startedAt: undefined,
    runAttempt: undefined,
    required: undefined,
  });
}

/**
 * One context of a commit's status check rollup (GraphQL): a check run or a
 * commit status, with whether branch protection requires it.
 */
export function mapRollupContext(node: unknown, headSha: string): GitHubCheckRun {
  const required = optBool(node, "isRequired", WHAT);
  if (at(node, "__typename") === "StatusContext") {
    const state = reqString(node, "state", WHAT);
    // EXPECTED: required but nothing has reported yet.
    const waiting = state === "PENDING" || state === "EXPECTED";
    const creator = graphqlActor(at(node, "creator"));
    return withoutUndefined<GitHubCheckRun>({
      name: reqString(node, "context", WHAT),
      status: state === "EXPECTED" ? "queued" : state === "PENDING" ? "in_progress" : "completed",
      conclusion: waiting
        ? undefined
        : state === "SUCCESS"
          ? "success"
          : state === "FAILURE" || state === "ERROR"
            ? "failure"
            : "unknown",
      source: creator?.login,
      pipelineId: undefined,
      annotationsId: undefined,
      url: optString(node, "targetUrl", WHAT),
      completedAt: undefined,
      headSha,
      origin: "status",
      sourceId: creator?.id === undefined ? undefined : `user:${creator.id}`,
      workflowPath: undefined,
      workflowMatchesBase: undefined,
      createdAt: optString(node, "createdAt", WHAT),
      startedAt: undefined,
      runAttempt: undefined,
      required,
    });
  }
  const said = reqString(node, "status", WHAT).toLowerCase();
  const status = checkStatus(said);
  const appId = optInt(node, "checkSuite.app.databaseId", WHAT);
  const slug = optString(node, "checkSuite.app.slug", WHAT);
  const suite = optInt(node, "checkSuite.databaseId", WHAT);
  const annotationsId = optInt(node, "databaseId", WHAT);
  const run = at(node, "checkSuite.workflowRun");
  const workflow: WorkflowOrigin | undefined = isRecord(run)
    ? withoutUndefined<WorkflowOrigin>({
        path: optString(run, "file.path", WHAT),
        runAttempt: optInt(run, "runAttempt", WHAT),
      })
    : undefined;
  return withoutUndefined<GitHubCheckRun>({
    name: reqString(node, "name", WHAT),
    status,
    awaitsPerson: awaitsPerson(said),
    conclusion:
      status === "completed"
        ? conclusion(optString(node, "conclusion", WHAT)?.toLowerCase())
        : undefined,
    source: slug,
    pipelineId: suite === undefined ? undefined : String(suite),
    annotationsId: annotationsId === undefined ? undefined : String(annotationsId),
    url: optString(node, "permalink", WHAT),
    completedAt: optString(node, "completedAt", WHAT),
    headSha,
    origin: "check-run",
    sourceId: checkSourceId(appId, slug, workflow),
    workflowPath: workflow?.path,
    workflowMatchesBase: undefined,
    createdAt: undefined,
    startedAt: optString(node, "startedAt", WHAT),
    runAttempt: workflow?.runAttempt,
    required,
  });
}

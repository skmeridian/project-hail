import type { JobKind } from "../../core/types.js";
import { formatDedupeKey, isValidRepoSlug } from "../../util/threadKey.js";
import { reviewEditVersion } from "../reviewVersion.js";
import { HostError, repoKeyFor, threadKeyFor } from "../types.js";
import type { NormalisedEvent, NormalisedPayload, RepoRef } from "../types.js";
import { canonicalLogin } from "./types.js";
import type { GitHubEventPayload } from "./types.js";
import { at, optBool, optInt, optString, reqInt, reqSha, reqString } from "./json.js";
import { BUILD_LOOK_INTAKE, issueLookEvent } from "../issueLook.js";
import { ownValue } from "../../util/ownValue.js";

/**
 * Pure mapping from a verified GitHub webhook delivery to a forge-neutral
 * event. It makes no decision beyond "is this shape worth a job": consent,
 * trust and every other gate are read fresh from the forge by the handler.
 *
 * Dedupe keys encode intent. State-shaped events (a pull request's head, a
 * push to a ref, checks at a commit) carry no event id, so while one is still
 * queued a newer one replaces it. Discrete events (a comment, a review) carry
 * their id and never collapse into each other.
 */

/** What {@link normaliseGitHubEvent} needs besides the parsed body. */
export interface GitHubEventInput {
  /** The `X-GitHub-Event` header. */
  readonly event: string;
  /** The `X-GitHub-Delivery` header, already prefixed for a non-default forge. */
  readonly deliveryId: string;
  /** The parsed JSON body. Untrusted in shape and content. */
  readonly body: unknown;
  readonly forgeId: string;
  readonly defaultForgeId: string;
  /**
   * Canonical logins (see `canonicalLogin`) of the bot's own identities. An
   * event whose sender is one of them is flagged `selfAuthored`.
   */
  readonly selfLogins?: ReadonlySet<string>;
  /**
   * Stable account ids of the bot's own identities. An id match flags the
   * event whatever the login says, so a renamed bot account is still itself.
   */
  readonly selfAccountIds?: ReadonlySet<string>;
  /**
   * When true, plain issue events become `run.build-look`. Production leaves
   * this off: no handler exists, and a `run.*` placeholder fails the job.
   */
  readonly buildLook?: boolean;
}

const WHAT = "github webhook";

/**
 * Pull request actions that become jobs, and the job kind each maps to.
 *
 * `ready_for_review` maps to `pr.opened` (a draft leaving draft is the moment
 * the pull request becomes actionable) and the merge-queue actions map to
 * `pr.edited` with their own dedupe discriminator, because the job-kind list
 * has no dedicated kinds for them. The native action is always kept in
 * `NormalisedEvent.action`, so a handler can tell them apart.
 */
const PR_ACTIONS: Readonly<Record<string, { kind: JobKind; discriminator?: string }>> = {
  opened: { kind: "pr.opened" },
  ready_for_review: { kind: "pr.opened" },
  synchronize: { kind: "pr.synchronize" },
  closed: { kind: "pr.closed" },
  reopened: { kind: "pr.reopened" },
  edited: { kind: "pr.edited" },
  labeled: { kind: "pr.labeled" },
  unlabeled: { kind: "pr.unlabeled" },
  enqueued: { kind: "pr.edited", discriminator: "merge-queue" },
  dequeued: { kind: "pr.edited", discriminator: "merge-queue" },
};

interface Context {
  readonly input: GitHubEventInput;
  readonly repo: RepoRef;
  readonly action: string | null;
}

function dedupeKey(concurrencyKey: string, kind: JobKind, discriminator?: string): string {
  try {
    return formatDedupeKey(concurrencyKey, kind, discriminator);
  } catch (err) {
    // A key part with whitespace or a delimiter: not something GitHub sends.
    throw new HostError(
      "validation",
      `${WHAT}: a field cannot be used in a dedupe key`,
      undefined,
      {
        cause: err,
      },
    );
  }
}

function threadEvent(
  ctx: Context,
  kind: JobKind,
  number: number,
  payload: NormalisedPayload,
  discriminator?: string,
): NormalisedEvent {
  if (number <= 0)
    throw new HostError("validation", `${WHAT}: pull request number is not positive`);
  const threadKey = threadKeyFor({ repo: ctx.repo, number }, ctx.input.defaultForgeId);
  return {
    deliveryId: ctx.input.deliveryId,
    event: ctx.input.event,
    action: ctx.action,
    kind,
    repo: ctx.repo,
    threadKey,
    concurrencyKey: threadKey,
    dedupeKey: dedupeKey(threadKey, kind, discriminator),
    payload: { pr: number, ...payload },
  };
}

function repoEvent(
  ctx: Context,
  kind: JobKind,
  discriminator: string,
  payload: NormalisedPayload,
): NormalisedEvent {
  const concurrencyKey = repoKeyFor(ctx.repo, ctx.input.defaultForgeId);
  return {
    deliveryId: ctx.input.deliveryId,
    event: ctx.input.event,
    action: ctx.action,
    kind,
    repo: ctx.repo,
    threadKey: null,
    concurrencyKey,
    dedupeKey: dedupeKey(concurrencyKey, kind, discriminator),
    payload,
  };
}

/** Drops members whose value is undefined, so optional fields stay absent under `exactOptionalPropertyTypes`. */
function compact(fields: { [K in keyof NormalisedPayload]: NormalisedPayload[K] | undefined }) {
  return Object.fromEntries(
    Object.entries(fields).filter((entry) => entry[1] !== undefined),
  ) as NormalisedPayload;
}

/**
 * The login and stable account id of the account behind an event: the one at
 * `preferred` when the payload has it, otherwise the sender. Login and id are
 * always taken from the same object, so the id never describes another
 * account than the login. The id is what the self-event guard compares.
 */
function accountOf(body: unknown, preferred?: string): { author: string; authorId?: string } {
  const named =
    preferred !== undefined && optString(body, `${preferred}.login`, WHAT) !== undefined;
  const from = named ? preferred : "sender";
  const author = reqString(body, `${from}.login`, WHAT);
  const id = optInt(body, `${from}.id`, WHAT);
  return id === undefined ? { author } : { author, authorId: String(id) };
}

function issueComment(ctx: Context): NormalisedEvent | null {
  if (ctx.action !== "created" && ctx.action !== "edited" && ctx.action !== "deleted") return null;
  const body = ctx.input.body;
  // `issue.pull_request` is present exactly when the issue is a pull request.
  if (at(body, "issue.pull_request") !== undefined && at(body, "issue.pull_request") !== null) {
    if (ctx.action === "deleted") return null;
    const commentId = String(reqInt(body, "comment.id", WHAT));
    return threadEvent(
      ctx,
      "comment",
      reqInt(body, "issue.number", WHAT),
      compact({
        commentId,
        // The same field the comments API reports, so a polled copy has the same version.
        editVersion:
          optString(body, "comment.updated_at", WHAT) ??
          optString(body, "comment.created_at", WHAT),
        // The author of the text, not the account that edited it: `comment.user`
        // is null for a deleted account, then the sender is the best hint.
        ...accountOf(body, "comment.user"),
        body: reqString(body, "comment.body", WHAT),
      }),
      commentId,
    );
  }
  const intake = ctx.input.buildLook ?? BUILD_LOOK_INTAKE;
  if (!intake) return null;
  const senderId = optInt(body, "sender.id", WHAT);
  if (senderId !== undefined && ctx.input.selfAccountIds?.has(String(senderId)) === true)
    return null;
  return issueLookEvent({
    intake,
    deliveryId: ctx.input.deliveryId,
    event: ctx.input.event,
    action: ctx.action,
    repo: ctx.repo,
    defaultForgeId: ctx.input.defaultForgeId,
    issue: reqInt(body, "issue.number", WHAT),
  });
}

const ISSUE_LOOK_ACTIONS: ReadonlySet<string> = new Set([
  "labeled",
  "unlabeled",
  "edited",
  "closed",
  "reopened",
  "deleted",
  "transferred",
]);

function issues(ctx: Context): NormalisedEvent | null {
  const body = ctx.input.body;
  // GitHub delivers pull requests on this event too. Those are not issues.
  const asPull = at(body, "issue.pull_request");
  if (asPull !== undefined && asPull !== null) return null;
  if (ctx.action === null || !ISSUE_LOOK_ACTIONS.has(ctx.action)) return null;
  const number = reqInt(body, "issue.number", WHAT);
  if (number <= 0) throw new HostError("validation", `${WHAT}: issue number is not positive`);
  const label =
    ctx.action === "labeled" || ctx.action === "unlabeled"
      ? optString(body, "label.name", WHAT)
      : undefined;
  return issueLookEvent({
    intake: ctx.input.buildLook ?? BUILD_LOOK_INTAKE,
    deliveryId: ctx.input.deliveryId,
    event: ctx.input.event,
    action: ctx.action,
    repo: ctx.repo,
    defaultForgeId: ctx.input.defaultForgeId,
    issue: number,
    ...(label === undefined ? {} : { label }),
  });
}

function pullRequest(ctx: Context): NormalisedEvent | null {
  const mapped = ctx.action === null ? undefined : ownValue(PR_ACTIONS, ctx.action);
  if (mapped === undefined) return null;
  const body = ctx.input.body;
  return threadEvent(
    ctx,
    mapped.kind,
    reqInt(body, "number", WHAT),
    compact({
      headSha: reqSha(body, "pull_request.head.sha", WHAT),
      headBranch: reqString(body, "pull_request.head.ref", WHAT),
      baseBranch: reqString(body, "pull_request.base.ref", WHAT),
      ...accountOf(body),
      label:
        ctx.action === "labeled" || ctx.action === "unlabeled"
          ? optString(body, "label.name", WHAT)
          : undefined,
      merged: ctx.action === "closed" ? optBool(body, "pull_request.merged", WHAT) : undefined,
      // Why the merge queue let go of the entry; it cannot be re-read later.
      conclusion: ctx.action === "dequeued" ? optString(body, "reason", WHAT) : undefined,
    }),
    mapped.discriminator,
  );
}

function pullRequestReview(ctx: Context): NormalisedEvent | null {
  if (ctx.action !== "submitted" && ctx.action !== "dismissed") return null;
  const body = ctx.input.body;
  const reviewId = String(reqInt(body, "review.id", WHAT));
  const reviewState = reqString(body, "review.state", WHAT).toLowerCase();
  return threadEvent(
    ctx,
    "review",
    reqInt(body, "pull_request.number", WHAT),
    compact({
      reviewId,
      // State and time together: a dismissal keeps the submission time, and must still be a new version.
      editVersion: reviewEditVersion(
        reviewState,
        optString(body, "review.submitted_at", WHAT),
        optString(body, "review.body", WHAT) ?? "",
      ),
      reviewState,
      ...accountOf(body, "review.user"),
      body: optString(body, "review.body", WHAT) ?? "",
      headSha: reqSha(body, "pull_request.head.sha", WHAT),
      // The commit the review was submitted against; it may trail the head.
      sha: reqSha(body, "review.commit_id", WHAT),
    }),
    reviewId,
  );
}

function push(ctx: Context): NormalisedEvent {
  const body = ctx.input.body;
  const ref = reqString(body, "ref", WHAT);
  return repoEvent(
    ctx,
    "push",
    ref,
    compact({
      ref,
      // All zeroes when the ref was deleted; the handler re-reads the branch.
      sha: reqSha(body, "after", WHAT),
      ...accountOf(body),
    }),
  );
}

function checkSuite(ctx: Context): NormalisedEvent | null {
  if (ctx.action !== "completed") return null;
  const body = ctx.input.body;
  const headSha = reqSha(body, "check_suite.head_sha", WHAT);
  return repoEvent(
    ctx,
    "check_suite",
    headSha,
    compact({
      headSha,
      headBranch: optString(body, "check_suite.head_branch", WHAT),
      conclusion: optString(body, "check_suite.conclusion", WHAT),
      checkName: optString(body, "check_suite.app.slug", WHAT),
    }),
  );
}

function workflowRun(ctx: Context): NormalisedEvent | null {
  if (ctx.action !== "completed") return null;
  const body = ctx.input.body;
  const headSha = reqSha(body, "workflow_run.head_sha", WHAT);
  return repoEvent(
    ctx,
    "workflow_run",
    headSha,
    compact({
      headSha,
      headBranch: optString(body, "workflow_run.head_branch", WHAT),
      conclusion: optString(body, "workflow_run.conclusion", WHAT),
      checkName: optString(body, "workflow_run.name", WHAT),
    }),
  );
}

/**
 * Maps one verified delivery to a {@link NormalisedEvent}, or null for an
 * event or action Hail does not act on (including `ping`).
 *
 * Call it only after the signature has been verified. It throws
 * `HostError("validation")` when a handled event lacks a field GitHub always
 * sends, rather than enqueue a job built from a guess. Error messages name
 * the field path, never the untrusted value.
 *
 * An event caused by one of `selfLogins` is still returned, flagged
 * `selfAuthored`, so it is recorded once and can never start work by itself.
 */
export function normaliseGitHubEvent(input: GitHubEventInput): NormalisedEvent | null {
  const handler = ownValue(HANDLERS, input.event);
  if (handler === undefined) return null;
  const slug = reqString(input.body, "repository.full_name", WHAT);
  if (!isValidRepoSlug(slug)) {
    throw new HostError("validation", `${WHAT}: "repository.full_name" is not a repository slug`);
  }
  const action = optString(input.body, "action", WHAT) ?? null;
  const repoId = optInt(input.body, "repository.id", WHAT);
  const repo: RepoRef = {
    forgeId: input.forgeId,
    slug,
    ...(repoId === undefined ? {} : { id: String(repoId) }),
  };
  const event = handler({ input, repo, action });
  if (event === null) return null;
  // `sender` is the account that performed the action, which is what decides
  // whether the bot is looking at its own write.
  const sender = optString(input.body, "sender.login", WHAT);
  const senderId = optInt(input.body, "sender.id", WHAT);
  const self =
    (senderId !== undefined && input.selfAccountIds?.has(String(senderId)) === true) ||
    (sender !== undefined && input.selfLogins?.has(canonicalLogin(sender)) === true);
  if (!self) return event;
  const payload: GitHubEventPayload = { ...event.payload, selfAuthored: true };
  return { ...event, payload };
}

const HANDLERS: Readonly<Record<string, (ctx: Context) => NormalisedEvent | null>> = {
  issue_comment: issueComment,
  issues,
  pull_request: pullRequest,
  pull_request_review: pullRequestReview,
  push,
  check_suite: checkSuite,
  workflow_run: workflowRun,
};

/** The GitHub webhook events the adapter turns into jobs; subscribe a hook or an App to exactly these. */
export const GITHUB_WEBHOOK_EVENTS: readonly string[] = Object.keys(HANDLERS);

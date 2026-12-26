import { createHmac, timingSafeEqual } from "node:crypto";

import type { JobKind } from "../../core/types.js";
import { HostError, repoKeyFor, threadKeyFor } from "../types.js";
import type { NormalisedEvent, NormalisedPayload, RepoRef } from "../types.js";
import type { WebhookHeaders, WebhookSource } from "../types.js";
import { FULL_COMMIT_ID } from "../../util/commitId.js";
import { parseBitbucketSlug } from "./config.js";
import type { ResolvedBitbucketOptions } from "./config.js";
import { accountIdOf, asRecord, asString, bareUuid, dig, digString } from "./wire.js";
import { needId, needRecord, needString, unexpected } from "./wire.js";
import type { Wire } from "./wire.js";

const SIGNATURE = /^sha256=([0-9a-f]{64})$/iu;

/**
 * True only when `signature` is the HMAC-SHA256 of `rawBody` under `secret`,
 * in the `sha256=<hex>` form Bitbucket sends in `X-Hub-Signature`. The digest
 * is computed over the bytes exactly as received and compared in constant
 * time. Any other method prefix is refused rather than guessed at.
 */
export function verifyBitbucketSignature(
  rawBody: Uint8Array,
  signature: string | undefined,
  secret: string | null,
): boolean {
  if (secret === null || secret === "" || signature === undefined) return false;
  const match = SIGNATURE.exec(signature.trim());
  if (match?.[1] === undefined) return false;
  const given = Buffer.from(match[1], "hex");
  const expected = createHmac("sha256", Buffer.from(secret, "utf8")).update(rawBody).digest();
  return given.length === expected.length && timingSafeEqual(given, expected);
}

interface Draft {
  readonly kind: JobKind;
  readonly action: string | null;
  /** The pull request number, or null for a repository-level event. */
  readonly pr: number | null;
  /** Appended to the dedupe key for discrete events; null for state-shaped ones. */
  readonly discriminator: string | null;
  readonly payload: NormalisedPayload;
}

/**
 * Webhook authentication and normalisation for Bitbucket Cloud.
 *
 * `verify` checks `X-Hub-Signature` over the raw bytes and never throws.
 * `parse` must only be called after it returned true. The result keeps a few
 * hint fields; handlers re-read every fact from the API before acting, so
 * nothing in a payload is ever a source of truth.
 */
export function createBitbucketWebhookSource(options: ResolvedBitbucketOptions): WebhookSource {
  return {
    verify(rawBody, headers) {
      try {
        return verifyBitbucketSignature(rawBody, headers["x-hub-signature"], options.webhookSecret);
      } catch {
        return false;
      }
    },
    parse(rawBody, headers) {
      return parseEvent(options, rawBody, headers);
    },
  };
}

function parseEvent(
  options: ResolvedBitbucketOptions,
  rawBody: Uint8Array,
  headers: WebhookHeaders,
): NormalisedEvent | null {
  const event = headers["x-event-key"];
  const requestId = headers["x-request-uuid"];
  if (event === undefined || event === "" || requestId === undefined || requestId === "") {
    throw new HostError("validation", "bitbucket: webhook lacks X-Event-Key or X-Request-UUID");
  }
  const body = decode(rawBody);
  const draft = draftFor(event, body);
  if (draft === null) return null;

  const slug = needString(dig(body, "repository", "full_name"), "repository.full_name");
  parseBitbucketSlug(slug);
  const repo: RepoRef = { forgeId: options.forgeId, slug };
  const threadKey =
    draft.pr === null ? null : threadKeyFor({ repo, number: draft.pr }, options.defaultForgeId);
  const concurrencyKey = threadKey ?? repoKeyFor(repo, options.defaultForgeId);
  const suffix = draft.discriminator === null ? "" : `:${draft.discriminator}`;
  return {
    deliveryId:
      options.forgeId === options.defaultForgeId ? requestId : `${options.forgeId}:${requestId}`,
    event,
    action: draft.action,
    kind: draft.kind,
    repo,
    threadKey,
    concurrencyKey,
    dedupeKey: `${concurrencyKey}:${draft.kind}${suffix}`,
    payload: draft.payload,
  };
}

function decode(rawBody: Uint8Array): Wire {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(rawBody));
  } catch {
    throw new HostError("validation", "bitbucket: webhook body is not UTF-8 JSON");
  }
  return needRecord(parsed, "webhook body");
}

function draftFor(event: string, body: Wire): Draft | null {
  switch (event) {
    case "pullrequest:created":
      return prDraft("pr.opened", "created", body);
    case "pullrequest:updated":
      // One event covers a new head, an edited title or description and a
      // changed reviewer list. The handler re-reads the pull request anyway,
      // so it is routed as the kind that assumes the most may have changed.
      return prDraft("pr.synchronize", "updated", body);
    case "pullrequest:fulfilled":
      return prDraft("pr.closed", "fulfilled", body, true);
    case "pullrequest:rejected":
      return prDraft("pr.closed", "rejected", body, false);
    case "pullrequest:approved":
      return reviewDraft("approved", "approved", body);
    case "pullrequest:unapproved":
      return reviewDraft("unapproved", "dismissed", body);
    case "pullrequest:changes_request_created":
      return reviewDraft("changes_request_created", "changes_requested", body);
    case "pullrequest:changes_request_removed":
      return reviewDraft("changes_request_removed", "dismissed", body);
    case "pullrequest:comment_created":
      return commentDraft("created", body);
    case "pullrequest:comment_updated":
      return commentDraft("updated", body);
    case "pullrequest:comment_resolved":
      return threadDraft("thread_resolved", body);
    case "pullrequest:comment_reopened":
      return threadDraft("thread_reopened", body);
    case "repo:commit_status_created":
      return statusDraft("created", body);
    case "repo:commit_status_updated":
      return statusDraft("updated", body);
    case "repo:push":
      return pushDraft(body);
    default:
      return null;
  }
}

function prHints(body: Wire): { pr: number; hints: NormalisedPayload } {
  const pull = needRecord(body["pullrequest"], "pullrequest");
  const headSha = digString(pull, "source", "commit", "hash");
  const headBranch = digString(pull, "source", "branch", "name");
  const baseBranch = digString(pull, "destination", "branch", "name");
  const author = digString(body, "actor", "uuid");
  const authorId = accountIdOf(author);
  return {
    pr: needId(pull["id"], "pullrequest.id"),
    hints: {
      pr: needId(pull["id"], "pullrequest.id"),
      // Bitbucket abbreviates this hash; it is a hint, never a commit to act on.
      ...(headSha === null ? {} : { headSha }),
      ...(headBranch === null ? {} : { headBranch }),
      ...(baseBranch === null ? {} : { baseBranch }),
      ...(author === null ? {} : { author }),
      ...(authorId === undefined ? {} : { authorId }),
    },
  };
}

function prDraft(kind: JobKind, action: string, body: Wire, merged?: boolean): Draft {
  const { pr, hints } = prHints(body);
  const payload = merged === undefined ? hints : { ...hints, merged };
  return { kind, action, pr, discriminator: null, payload };
}

function reviewDraft(action: string, reviewState: string, body: Wire): Draft {
  const { pr, hints } = prHints(body);
  const actor = needString(dig(body, "actor", "uuid"), "actor.uuid");
  // Bitbucket gives an approval no id. One account holds one position at a
  // time, so account plus position identifies it, and polling can rebuild the
  // same key from the participant list.
  const reviewId = `${bareUuid(actor)}.${reviewState}`;
  return {
    kind: "review",
    action,
    pr,
    discriminator: reviewId,
    payload: { ...hints, reviewId, reviewState },
  };
}

function commentHints(body: Wire): { pr: number; id: string; payload: NormalisedPayload } {
  const { pr, hints } = prHints(body);
  const comment = needRecord(body["comment"], "comment");
  const id = String(needId(comment["id"], "comment.id"));
  const text = digString(comment, "content", "raw");
  // The comment's update time (its creation time when never edited): the same
  // field the comments API reports, so a polled copy has the same version.
  const editVersion = digString(comment, "updated_on") ?? digString(comment, "created_on");
  return {
    pr,
    id,
    payload: {
      ...hints,
      commentId: id,
      ...(editVersion === null ? {} : { editVersion }),
      ...(text === null ? {} : { body: text }),
    },
  };
}

function commentDraft(action: string, body: Wire): Draft {
  const { pr, id, payload } = commentHints(body);
  return { kind: "comment", action, pr, discriminator: id, payload };
}

function threadDraft(action: string, body: Wire): Draft {
  const { pr, id, payload } = commentHints(body);
  return { kind: "review", action, pr, discriminator: `thread-${id}`, payload };
}

/** The commit a link names, with nothing but the end of the path segment after it. */
const COMMIT_LINK = new RegExp(`/commit/(${FULL_COMMIT_ID})(?:[/?#]|$)`, "iu");

function statusDraft(action: string, body: Wire): Draft {
  const status = needRecord(body["commit_status"], "commit_status");
  const href = needString(dig(status, "links", "commit", "href"), "commit_status.links.commit");
  const sha = COMMIT_LINK.exec(href)?.[1]?.toLowerCase();
  if (sha === undefined) throw unexpected("commit_status.links.commit names no full commit id");
  const state = asString(status["state"]);
  const ref = asString(status["refname"]);
  return {
    kind: "check_suite",
    action,
    pr: null,
    // State-shaped per commit: the newest status for a commit replaces a queued older one.
    discriminator: sha,
    payload: {
      sha,
      checkName: needString(status["key"], "commit_status.key"),
      ...(state === null ? {} : { conclusion: state }),
      ...(ref === null || ref === "" ? {} : { ref }),
    },
  };
}

function pushDraft(body: Wire): Draft | null {
  const changes = dig(body, "push", "changes");
  if (!Array.isArray(changes)) throw unexpected("push.changes is not an array");
  // A payload can list several updated refs but one event becomes one job.
  // The first branch that still exists is reported; pull request heads are
  // also announced by `pullrequest:updated`, so nothing depends on the rest.
  for (const change of changes) {
    const target = asRecord(dig(change, "new"));
    if (target === null || target["type"] !== "branch") continue;
    const name = needString(target["name"], "push.changes.new.name");
    const sha = digString(target, "target", "hash");
    const ref = `refs/heads/${name}`;
    const author = digString(body, "actor", "uuid");
    const authorId = accountIdOf(author);
    return {
      kind: "push",
      action: null,
      pr: null,
      discriminator: ref,
      payload: {
        ref,
        ...(sha === null ? {} : { sha }),
        ...(author === null ? {} : { author }),
        ...(authorId === undefined ? {} : { authorId }),
      },
    };
  }
  return null;
}

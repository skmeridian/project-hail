import type { JobKind } from "../../core/types.js";
import { formatDedupeKey, isValidRepoSlug } from "../../util/threadKey.js";
import { HostError, repoKeyFor, threadKeyFor } from "../types.js";
import type { NormalisedEvent, NormalisedPayload, RepoRef, WebhookHeaders } from "../types.js";
import { asWire, isWire, optBool, optInt, optSha, optStr, optWire } from "./wire.js";
import type { Wire } from "./wire.js";
import { ownValue } from "../../util/ownValue.js";

/** The identity of the instance an event came from. */
export interface WebhookScope {
  readonly forgeId: string;
  readonly defaultForgeId: string;
}

const DELIVERY_HEADERS = ["x-gitea-delivery", "x-forgejo-delivery", "x-github-delivery"] as const;
const EVENT_TYPE_HEADERS = ["x-gitea-event-type", "x-forgejo-event-type"] as const;
const EVENT_HEADERS = ["x-gitea-event", "x-forgejo-event", "x-github-event"] as const;

/** Pull request actions and the job kind each becomes. Actions not listed are ignored. */
const PR_ACTIONS: Readonly<Record<string, JobKind>> = {
  opened: "pr.opened",
  closed: "pr.closed",
  reopened: "pr.reopened",
  edited: "pr.edited",
  synchronized: "pr.synchronize",
  // The payload does not say which label changed, so these are only a hint
  // that labels moved; consent is always re-read from the forge.
  label_updated: "pr.labeled",
  label_cleared: "pr.unlabeled",
  // Reviewer and assignee changes matter to `reviewer` consent. There is no
  // dedicated job kind, so they arrive as an edit of the pull request.
  assigned: "pr.edited",
  unassigned: "pr.edited",
  review_requested: "pr.edited",
  review_request_removed: "pr.edited",
};

/** Review event types (the `review.type` field, with or without the `_review` infix) and the normalised state. */
const REVIEW_STATES: Readonly<Record<string, string>> = {
  pull_request_review_approved: "approved",
  pull_request_approved: "approved",
  pull_request_review_rejected: "changes_requested",
  pull_request_rejected: "changes_requested",
  pull_request_review_comment: "commented",
  pull_request_comment: "commented",
};

function invalid(what: string): HostError {
  return new HostError("validation", `not a Gitea or Forgejo webhook: ${what}`);
}

function firstHeader(headers: WebhookHeaders, names: readonly string[]): string | undefined {
  for (const name of names) {
    const value = headers[name]?.trim();
    if (value !== undefined && value !== "") return value;
  }
  return undefined;
}

function login(wire: Wire | undefined): string | undefined {
  if (wire === undefined) return undefined;
  return optStr(wire, "login") ?? optStr(wire, "username");
}

/**
 * The account behind an event: the login and stable id (`Actor.id`) of the
 * first candidate that carries a login. Both come from the same object, so
 * an id is never paired with another account's login. Hints, like `author`.
 */
function who(...candidates: (Wire | undefined)[]): { author?: string; authorId?: string } {
  for (const wire of candidates) {
    const author = login(wire);
    if (wire === undefined || author === undefined) continue;
    const id = optInt(wire, "id");
    return { author, ...(id !== undefined && id > 0 ? { authorId: String(id) } : {}) };
  }
  return {};
}

/** Drops undefined members so the payload satisfies `exactOptionalPropertyTypes`. */
function compact(payload: { [K in keyof NormalisedPayload]: NormalisedPayload[K] | undefined }) {
  return Object.fromEntries(
    Object.entries(payload).filter((entry) => entry[1] !== undefined),
  ) as NormalisedPayload;
}

interface Envelope {
  readonly scope: WebhookScope;
  readonly deliveryId: string;
  readonly event: string;
  readonly action: string | null;
  readonly repo: RepoRef;
}

function prEvent(
  envelope: Envelope,
  kind: JobKind,
  number: number,
  discriminator: string | undefined,
  payload: NormalisedPayload,
): NormalisedEvent {
  const threadKey = threadKeyFor({ repo: envelope.repo, number }, envelope.scope.defaultForgeId);
  return {
    deliveryId: envelope.deliveryId,
    event: envelope.event,
    action: envelope.action,
    kind,
    repo: envelope.repo,
    threadKey,
    concurrencyKey: threadKey,
    dedupeKey: formatDedupeKey(threadKey, kind, discriminator),
    payload,
  };
}

function repoEvent(
  envelope: Envelope,
  kind: JobKind,
  discriminator: string,
  payload: NormalisedPayload,
): NormalisedEvent {
  const repoKey = repoKeyFor(envelope.repo, envelope.scope.defaultForgeId);
  return {
    deliveryId: envelope.deliveryId,
    event: envelope.event,
    action: envelope.action,
    kind,
    repo: envelope.repo,
    threadKey: null,
    concurrencyKey: repoKey,
    dedupeKey: formatDedupeKey(repoKey, kind, discriminator),
    payload,
  };
}

/** A value usable as a dedupe discriminator: no whitespace, or nothing. */
function discriminatorOf(value: string | undefined): string | undefined {
  return value !== undefined && value !== "" && !/\s/u.test(value) ? value : undefined;
}

function headFields(pull: Wire): Pick<NormalisedPayload, "headSha" | "headBranch" | "baseBranch"> {
  const head = optWire(pull, "head");
  const base = optWire(pull, "base");
  return compact({
    headSha: head === undefined ? undefined : optSha(head["sha"]),
    headBranch: head === undefined ? undefined : optStr(head, "ref"),
    baseBranch: base === undefined ? undefined : optStr(base, "ref"),
  });
}

function pullNumber(body: Wire, pull: Wire | undefined): number {
  const number =
    optInt(body, "number") ??
    (pull === undefined ? undefined : optInt(pull, "number")) ??
    optInt(optWire(body, "issue") ?? {}, "number");
  if (number === undefined || number <= 0) throw invalid("no pull request number");
  return number;
}

function parsePush(envelope: Envelope, body: Wire): NormalisedEvent | null {
  const ref = discriminatorOf(optStr(body, "ref"));
  if (ref === undefined) throw invalid("push without a ref");
  return repoEvent(
    envelope,
    "push",
    ref,
    compact({
      ref,
      sha: optSha(body["after"]),
      ...who(optWire(body, "pusher"), optWire(body, "sender")),
    }),
  );
}

function parseStatus(envelope: Envelope, body: Wire): NormalisedEvent | null {
  const commit = optSha(body["sha"]);
  if (commit === undefined) throw invalid("status without a commit id");
  return repoEvent(
    envelope,
    "check_suite",
    commit,
    compact({
      sha: commit,
      checkName: optStr(body, "context"),
      conclusion: optStr(body, "state"),
      ...who(optWire(body, "sender")),
    }),
  );
}

function parseWorkflowRun(envelope: Envelope, body: Wire): NormalisedEvent | null {
  const run = optWire(body, "workflow_run");
  const commit = run === undefined ? undefined : optSha(run["head_sha"]);
  // The run object's fields are not spelled out in the webhook reference;
  // without a commit id there is nothing a handler could act on.
  if (run === undefined || commit === undefined) return null;
  return repoEvent(
    envelope,
    "workflow_run",
    commit,
    compact({
      sha: commit,
      checkName: optStr(run, "name") ?? optStr(run, "display_title"),
      conclusion: optStr(run, "conclusion") ?? optStr(run, "status"),
      headBranch: optStr(run, "head_branch"),
    }),
  );
}

function parseReview(envelope: Envelope, body: Wire, pull: Wire, review: Wire): NormalisedEvent {
  const number = pullNumber(body, pull);
  const type = optStr(review, "type") ?? envelope.event;
  const reviewState = ownValue(REVIEW_STATES, type) ?? "commented";
  const sender = who(optWire(body, "sender"));
  const author = sender.author;
  const head = headFields(pull);
  const id = optInt(review, "id");
  // The reference does not promise a review id in the payload. Without one
  // the key is built from what identifies the review well enough for dedupe
  // while queued: the head it was made on, its state and its author.
  const discriminator =
    id !== undefined
      ? String(id)
      : discriminatorOf([head.headSha ?? "nohead", reviewState, author ?? "unknown"].join("."));
  return prEvent(
    envelope,
    "review",
    number,
    discriminator ?? envelope.deliveryId,
    compact({
      pr: number,
      ...head,
      reviewId: id === undefined ? undefined : String(id),
      reviewState,
      ...sender,
      body: optStr(review, "content"),
    }),
  );
}

function parseComment(envelope: Envelope, body: Wire, comment: Wire): NormalisedEvent | null {
  const pull = optWire(body, "pull_request");
  // Comments on plain issues are not acted on.
  if (optBool(body, "is_pull") !== true && pull === undefined) return null;
  if (envelope.action !== "created" && envelope.action !== "edited") return null;
  const id = optInt(comment, "id");
  if (id === undefined) throw invalid("comment without an id");
  const number = pullNumber(body, pull);
  return prEvent(
    envelope,
    "comment",
    number,
    String(id),
    compact({
      pr: number,
      ...(pull === undefined ? {} : headFields(pull)),
      commentId: String(id),
      // The comment's update time (its creation time when never edited): the
      // same field the comments API reports, so a polled copy has the same version.
      editVersion: optStr(comment, "updated_at") ?? optStr(comment, "created_at"),
      ...who(optWire(comment, "user"), optWire(body, "sender")),
      body: optStr(comment, "body"),
    }),
  );
}

function parsePull(envelope: Envelope, body: Wire, pull: Wire): NormalisedEvent | null {
  const kind = envelope.action === null ? undefined : ownValue(PR_ACTIONS, envelope.action);
  if (kind === undefined) return null;
  const number = pullNumber(body, pull);
  return prEvent(
    envelope,
    kind,
    number,
    undefined,
    compact({
      pr: number,
      ...headFields(pull),
      ...who(optWire(body, "sender")),
      merged: optBool(pull, "merged"),
    }),
  );
}

/**
 * Normalises a verified Gitea or Forgejo delivery. The caller has already
 * checked the signature over these exact bytes; nothing here is trusted
 * beyond that, and every text field copied out stays untrusted data.
 *
 * Returns null for an event Hail does not act on. Only JSON bodies are
 * accepted: the form-encoded and GET delivery styles are refused.
 *
 * @throws {HostError} `validation` when the body is not a delivery of this forge.
 */
export function parseGiteaWebhook(
  rawBody: Uint8Array,
  headers: WebhookHeaders,
  scope: WebhookScope,
): NormalisedEvent | null {
  const delivery = firstHeader(headers, DELIVERY_HEADERS);
  if (delivery === undefined || /\s/u.test(delivery)) throw invalid("no delivery id header");
  const event = firstHeader(headers, EVENT_TYPE_HEADERS) ?? firstHeader(headers, EVENT_HEADERS);
  if (event === undefined) throw invalid("no event header");

  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(rawBody));
  } catch {
    throw invalid("the body is not JSON");
  }
  const body = asWire(parsed, "webhook body");

  const repository = optWire(body, "repository");
  const slug = repository === undefined ? undefined : optStr(repository, "full_name");
  if (slug === undefined || !isValidRepoSlug(slug) || slug.split("/").length !== 2) {
    // Organisation- and instance-level events without a repository are not acted on.
    if (repository === undefined) return null;
    throw invalid("no usable repository name");
  }

  const envelope: Envelope = {
    scope,
    deliveryId: scope.forgeId === scope.defaultForgeId ? delivery : `${scope.forgeId}:${delivery}`,
    event,
    action: optStr(body, "action") ?? null,
    repo: { forgeId: scope.forgeId, slug },
  };

  if (event === "push") return parsePush(envelope, body);
  if (event === "status") return parseStatus(envelope, body);
  if (event === "workflow_run") return parseWorkflowRun(envelope, body);

  // The remaining events are told apart by what the body carries, because the
  // two event headers name comment and review events differently.
  const pull = optWire(body, "pull_request");
  const review = body["review"];
  if (pull !== undefined && isWire(review)) return parseReview(envelope, body, pull, review);
  const comment = optWire(body, "comment");
  if (comment !== undefined) return parseComment(envelope, body, comment);
  if (pull !== undefined && event.startsWith("pull_request")) {
    return parsePull(envelope, body, pull);
  }
  return null;
}

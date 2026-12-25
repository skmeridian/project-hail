import { createHash } from "node:crypto";

import type { JobKind } from "../../core/types.js";
import { formatDedupeKey } from "../../util/threadKey.js";
import { HostError, repoKeyFor, threadKeyFor } from "../types.js";
import type { NormalisedEvent, NormalisedPayload, RepoRef, WebhookHeaders } from "../types.js";
import { isGitLabProjectPath } from "./api.js";
import { asObject, int, optBool, optInt, optObject, optStr, str } from "./wire.js";
import type { Wire } from "./wire.js";

/** Which forge instance the events belong to. */
export interface ParseContext {
  readonly forgeId: string;
  readonly defaultForgeId: string;
}

interface Draft {
  readonly kind: JobKind;
  readonly action: string | null;
  /** Merge request number, or null for a repository-level event. */
  readonly pr: number | null;
  /** Discrete events name their id; state-shaped events leave it out so the newest wins. */
  readonly discriminator?: string;
  readonly payload: NormalisedPayload;
}

/** Titles of the labels in one side of a `changes.labels` entry. */
function labelTitles(value: unknown): string[] {
  return (Array.isArray(value) ? (value as unknown[]) : [])
    .map((label) => optStr(asObject(label, "label"), "title"))
    .filter((title): title is string => title !== undefined);
}

/**
 * Labels added and removed by one `changes.labels` entry of a merge request
 * event, by title. Exported so a polling ingest can apply the same rule.
 */
export function labelChanges(labels: Wire): { added: string[]; removed: string[] } {
  const before = labelTitles(labels["previous"]);
  const after = labelTitles(labels["current"]);
  return {
    added: after.filter((title) => !before.includes(title)),
    removed: before.filter((title) => !after.includes(title)),
  };
}

function defined<T extends object>(fields: T): { [K in keyof T]: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(fields).filter((entry) => entry[1] !== undefined)) as {
    [K in keyof T]: Exclude<T[K], undefined>;
  };
}

/** The stable account id of the user behind an event, as `Actor.id` spells it. */
function userIdOf(holder: Wire | undefined, key = "id"): string | undefined {
  const id = holder === undefined ? undefined : optInt(holder, key);
  return id === undefined ? undefined : String(id);
}

function mergeRequestEvent(body: Wire): Draft | null {
  const attrs = asObject(body["object_attributes"], "object_attributes");
  const action = optStr(attrs, "action") ?? null;
  const author = optStr(optObject(body, "user") ?? {}, "username");
  const lastCommit = optObject(attrs, "last_commit");
  const base: NormalisedPayload = defined({
    authorId: userIdOf(optObject(body, "user")),
    pr: int(attrs, "iid", "object_attributes"),
    headSha: lastCommit === undefined ? undefined : optStr(lastCommit, "id"),
    headBranch: optStr(attrs, "source_branch"),
    baseBranch: optStr(attrs, "target_branch"),
    author,
  });
  const pr = int(attrs, "iid", "object_attributes");
  const plain = (kind: JobKind, extra: NormalisedPayload = {}): Draft => ({
    kind,
    action,
    pr,
    payload: { ...base, ...extra },
  });
  switch (action) {
    case "open":
      return plain("pr.opened");
    case "reopen":
      return plain("pr.reopened");
    case "close":
      return plain("pr.closed", { merged: false });
    case "merge":
      return plain("pr.closed", { merged: true });
    case "approval":
    case "unapproval": {
      // One user's approval given or withdrawn. The aggregate `approved` and
      // `unapproved` actions describe the same change again and are ignored.
      const state = action === "approval" ? "approved" : "dismissed";
      return {
        ...plain("review", { reviewState: state }),
        discriminator: `${action}.${author ?? "unknown"}.${base.headSha ?? "nohead"}`,
      };
    }
    case "update": {
      // A new head: `oldrev` is present only when the code changed.
      if (optStr(attrs, "oldrev") !== undefined) return plain("pr.synchronize");
      const labels = optObject(optObject(body, "changes") ?? {}, "labels");
      if (labels !== undefined) {
        const { added, removed } = labelChanges(labels);
        if (added[0] !== undefined) return plain("pr.labeled", { label: added[0] });
        if (removed[0] !== undefined) return plain("pr.unlabeled", { label: removed[0] });
      }
      return plain("pr.edited");
    }
    default:
      return null;
  }
}

function noteEvent(body: Wire): Draft | null {
  const attrs = asObject(body["object_attributes"], "object_attributes");
  // Only merge request notes: issue numbers share no number space with merge requests.
  if (optStr(attrs, "noteable_type") !== "MergeRequest") return null;
  if (optBool(attrs, "system") === true) return null;
  const mr = asObject(body["merge_request"], "merge_request");
  const id = String(int(attrs, "id", "object_attributes"));
  const lastCommit = optObject(mr, "last_commit");
  return {
    kind: "comment",
    action: optStr(attrs, "action") ?? "create",
    pr: int(mr, "iid", "merge_request"),
    discriminator: id,
    payload: defined({
      pr: int(mr, "iid", "merge_request"),
      commentId: id,
      // The note's update time (its creation time when never edited): the same
      // field the notes API reports, so a polled copy has the same version.
      editVersion: optStr(attrs, "updated_at") ?? optStr(attrs, "created_at"),
      body: str(attrs, "note", "object_attributes"),
      author: optStr(optObject(body, "user") ?? {}, "username"),
      authorId: userIdOf(optObject(body, "user")),
      headSha: lastCommit === undefined ? undefined : optStr(lastCommit, "id"),
    }),
  };
}

function pipelineEvent(body: Wire): Draft {
  const attrs = asObject(body["object_attributes"], "object_attributes");
  const mr = optObject(body, "merge_request");
  const pr = mr === undefined ? null : int(mr, "iid", "merge_request");
  const status = str(attrs, "status", "object_attributes");
  return {
    kind: "workflow_run",
    action: status,
    pr,
    discriminator: String(int(attrs, "id", "object_attributes")),
    payload: defined({
      pr: pr ?? undefined,
      sha: str(attrs, "sha", "object_attributes"),
      ref: optStr(attrs, "ref"),
      checkName: optStr(attrs, "name") ?? "pipeline",
      conclusion: status,
    }),
  };
}

function pushEvent(body: Wire): Draft {
  const ref = str(body, "ref", "push");
  return {
    kind: "push",
    action: null,
    pr: null,
    discriminator: ref,
    payload: defined({
      ref,
      sha: str(body, "after", "push"),
      headBranch: ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : undefined,
      author: optStr(body, "user_username"),
      authorId: userIdOf(body, "user_id"),
    }),
  };
}

/**
 * A delivery id that stays the same when GitLab resends a request:
 * `webhook-id` or `Idempotency-Key` where the instance sends one, otherwise a
 * digest of the body. On a non-default forge it is prefixed with the forge id
 * so ids from two instances cannot collide.
 */
function deliveryIdOf(rawBody: Uint8Array, headers: WebhookHeaders, context: ParseContext): string {
  const stated = headers["webhook-id"] ?? headers["idempotency-key"];
  const id =
    stated !== undefined && /^[\w.:-]{1,200}$/u.test(stated)
      ? stated
      : `sha256-${createHash("sha256").update(rawBody).digest("hex")}`;
  return context.forgeId === context.defaultForgeId ? id : `${context.forgeId}:${id}`;
}

/**
 * Normalises a VERIFIED GitLab webhook request. The caller has already
 * authenticated the raw bytes; this function must not be reached otherwise.
 *
 * Mapping: Merge Request Hook → `pr.*` and `review`; Note Hook on a merge
 * request → `comment`; Pipeline Hook → `workflow_run`; Push Hook → `push`.
 * Everything else, including system notes, Job Hooks and tag pushes, is null.
 * The payload keeps only a few fields as hints; handlers re-read every fact.
 *
 * @throws HostError `validation` when the body is not what GitLab sends.
 */
export function parseGitLabWebhook(
  rawBody: Uint8Array,
  headers: WebhookHeaders,
  context: ParseContext,
): NormalisedEvent | null {
  const event = headers["x-gitlab-event"];
  if (event === undefined) throw new HostError("validation", "missing X-Gitlab-Event header");
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(rawBody));
  } catch {
    throw new HostError("validation", "the webhook body is not JSON");
  }
  const body = asObject(parsed, "webhook body");
  const draft =
    event === "Merge Request Hook"
      ? mergeRequestEvent(body)
      : event === "Note Hook"
        ? noteEvent(body)
        : event === "Pipeline Hook"
          ? pipelineEvent(body)
          : event === "Push Hook"
            ? pushEvent(body)
            : null;
  if (draft === null) return null;

  const slug = str(asObject(body["project"], "project"), "path_with_namespace", "project");
  if (!isGitLabProjectPath(slug)) throw new HostError("validation", "not a GitLab project path");
  const repo: RepoRef = { forgeId: context.forgeId, slug };
  let threadKey: string | null;
  let concurrencyKey: string;
  let dedupeKey: string;
  try {
    threadKey =
      draft.pr === null ? null : threadKeyFor({ repo, number: draft.pr }, context.defaultForgeId);
    concurrencyKey = threadKey ?? repoKeyFor(repo, context.defaultForgeId);
    dedupeKey = formatDedupeKey(concurrencyKey, draft.kind, draft.discriminator);
  } catch {
    throw new HostError("validation", "the event cannot be keyed");
  }
  return {
    deliveryId: deliveryIdOf(rawBody, headers, context),
    event,
    action: draft.action,
    kind: draft.kind,
    repo,
    threadKey,
    concurrencyKey,
    dedupeKey,
    payload: draft.payload,
  };
}

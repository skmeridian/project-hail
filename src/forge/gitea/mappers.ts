import type {
  Actor,
  ChangedFile,
  CheckRun,
  Comment,
  Mergeability,
  PullRequest,
  RepoRef,
  Review,
} from "../types.js";
import { asWire, child, int, list, optBool, optInt, optSha, optStr, optWire } from "./wire.js";
import { sha, str, text, unexpected } from "./wire.js";
import type { Wire } from "./wire.js";
import { ownValue } from "../../util/ownValue.js";

/**
 * Title prefixes that mark a work-in-progress pull request on a default
 * installation. Used only when the response carries no `draft` flag.
 */
export const DRAFT_PREFIXES: readonly string[] = ["WIP:", "[WIP]"];

/** True when the title starts with a work-in-progress prefix (case-insensitive). */
export function hasDraftPrefix(title: string): boolean {
  const upper = title.trimStart().toUpperCase();
  return DRAFT_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

/**
 * An account. `id` is the numeric user id, which survives a rename; an
 * object without a positive id yields an actor without one, and such an
 * actor holds no role. Forgejo marks automation with `is_bot`, Gitea with
 * `type: "Bot"`; when neither field is present the flag stays undefined
 * rather than claiming the account is human.
 */
export function toActor(value: unknown, what: string): Actor {
  const wire = asWire(value, what);
  const login = optStr(wire, "login") ?? optStr(wire, "username");
  if (login === undefined || login === "") throw unexpected(`${what} has no login`);
  const rawId = optInt(wire, "id");
  const id = rawId !== undefined && rawId > 0 ? { id: String(rawId) } : {};
  const isBot = optBool(wire, "is_bot");
  if (isBot !== undefined) return { login, ...id, isBot };
  const type = optStr(wire, "type");
  return type === undefined ? { login, ...id } : { login, ...id, isBot: type === "Bot" };
}

function optActor(wire: Wire, key: string): Actor | null {
  const value = optWire(wire, key);
  if (value === undefined) return null;
  const login = optStr(value, "login") ?? optStr(value, "username");
  return login === undefined || login === "" ? null : toActor(value, key);
}

function labelNames(wire: Wire, what: string): string[] {
  return list(wire, "labels", what).map((label) => str(asWire(label, "label"), "name", "label"));
}

/**
 * True unless both ends provably live in the same repository. An unreadable
 * answer counts as a fork, because Hail must never push to one.
 */
function headIsFork(head: Wire, base: Wire): boolean {
  const headId = optInt(head, "repo_id");
  const baseId = optInt(base, "repo_id");
  if (headId !== undefined && baseId !== undefined) return headId !== baseId;
  const headName = optStr(optWire(head, "repo") ?? {}, "full_name");
  const baseName = optStr(optWire(base, "repo") ?? {}, "full_name");
  return headName === undefined || baseName === undefined || headName !== baseName;
}

/** Maps the documented `PullRequest` object. Every text field stays untrusted data. */
export function toPullRequest(value: unknown, repo: RepoRef): PullRequest {
  const what = "pull request";
  const wire = asWire(value, what);
  const head = child(wire, "head", what);
  const base = child(wire, "base", what);
  const merged = optBool(wire, "merged") === true;
  const rawState = str(wire, "state", what);
  if (rawState !== "open" && rawState !== "closed") throw unexpected("pull request state");
  const title = str(wire, "title", what);
  const mergedAt = optStr(wire, "merged_at");
  const mergeCommit = merged ? optSha(wire["merge_commit_sha"]) : undefined;
  // The id of the repository that has the name now: what the lease is checked against.
  const repoId = optInt(base, "repo_id") ?? optInt(optWire(base, "repo") ?? {}, "id");
  return {
    ref: {
      repo: repoId === undefined ? repo : { ...repo, id: String(repoId) },
      number: int(wire, "number", what),
    },
    hostId: String(int(wire, "id", what)),
    state: merged ? "merged" : rawState,
    draft: optBool(wire, "draft") ?? hasDraftPrefix(title),
    title,
    body: text(wire, "body"),
    author: toActor(wire["user"], "pull request author"),
    headBranch: str(head, "ref", "pull request head"),
    headSha: sha(head["sha"], "pull request head"),
    headIsFork: headIsFork(head, base),
    baseBranch: str(base, "ref", "pull request base"),
    labels: labelNames(wire, what),
    requestedReviewers: list(wire, "requested_reviewers", what).map((user) =>
      toActor(user, "requested reviewer"),
    ),
    updatedAt: str(wire, "updated_at", what),
    ...(merged && mergedAt !== undefined ? { mergedAt } : {}),
    ...(mergeCommit === undefined ? {} : { mergeCommit }),
    url: str(wire, "html_url", what),
  };
}

/**
 * Mergeability from the pull request object. `conflicts: "none"` is claimed
 * only on a positive answer; everything unclear is `unknown` or
 * `conflicting`, never a guess towards mergeable.
 */
export function toMergeability(value: unknown): Mergeability {
  const wire = asWire(value, "pull request");
  const mergeable = optBool(wire, "mergeable");
  const state = optStr(wire, "mergeable_state");
  const draft = optBool(wire, "draft") === true;
  const open = optStr(wire, "state") === "open" && optBool(wire, "merged") !== true;
  const raw = `mergeable=${String(mergeable)}${state === undefined ? "" : ` state=${state}`}`;
  if (!open) return { conflicts: "unknown", hostVerdict: "unknown", raw };
  if (state === "clean") return { conflicts: "none", hostVerdict: "clean", raw };
  if (state === "dirty") return { conflicts: "conflicting", hostVerdict: "blocked", raw };
  if (state === "blocked") {
    return { conflicts: mergeable === true ? "none" : "unknown", hostVerdict: "blocked", raw };
  }
  if (state !== undefined) return { conflicts: "unknown", hostVerdict: "unknown", raw };
  // No detailed state (Forgejo, older Gitea): only the boolean is available.
  if (mergeable === true) return { conflicts: "none", raw };
  // On Gitea a draft reads as not mergeable whatever its content, so a draft's
  // `false` says nothing about conflicts.
  if (mergeable === false && !draft) return { conflicts: "conflicting", raw };
  return { conflicts: "unknown", raw };
}

/**
 * Maps the documented `Comment` object. The reference has no edit flag and
 * names no editor, only `updated_at`; a comment without it is in an unknown
 * edit state and is never a command.
 */
export function toComment(value: unknown): Comment {
  const what = "comment";
  const wire = asWire(value, what);
  const updatedAt = optStr(wire, "updated_at");
  return {
    id: String(int(wire, "id", what)),
    author: toActor(wire["user"], "comment author"),
    body: text(wire, "body"),
    createdAt: str(wire, "created_at", what),
    ...(updatedAt === undefined ? {} : { updatedAt }),
  };
}

const REVIEW_STATES: Readonly<Record<string, Review["state"]>> = {
  APPROVED: "approved",
  REQUEST_CHANGES: "changes_requested",
  COMMENT: "commented",
  PENDING: "pending",
};

/**
 * Maps the documented `PullReview` object, or returns null for a
 * `REQUEST_REVIEW` entry, which is a request for a review and not a review.
 * An unknown state is an error: a verdict is never inferred.
 */
export function toReview(value: unknown): Review | null {
  const what = "review";
  const wire = asWire(value, what);
  const rawState = str(wire, "state", what);
  if (rawState === "REQUEST_REVIEW") return null;
  const state = ownValue(REVIEW_STATES, rawState);
  if (state === undefined) throw unexpected("review state");
  const commit = optSha(wire["commit_id"]);
  const submittedAt = optStr(wire, "submitted_at") ?? optStr(wire, "updated_at");
  if (submittedAt === undefined) throw unexpected("review has no time");
  return {
    id: String(int(wire, "id", what)),
    author: toActor(wire["user"], "review author"),
    state: optBool(wire, "dismissed") === true ? "dismissed" : state,
    body: text(wire, "body"),
    ...(commit === undefined ? {} : { commit }),
    submittedAt,
  };
}

const FILE_STATUSES: Readonly<Record<string, ChangedFile["status"]>> = {
  added: "added",
  modified: "modified",
  changed: "modified",
  deleted: "removed",
  removed: "removed",
  renamed: "renamed",
  copied: "copied",
};

/** Maps the documented `ChangedFile` object. The endpoint carries no patch text. */
export function toChangedFile(value: unknown): ChangedFile {
  const what = "changed file";
  const wire = asWire(value, what);
  const previousPath = optStr(wire, "previous_filename");
  return {
    path: str(wire, "filename", what),
    status: ownValue(FILE_STATUSES, optStr(wire, "status") ?? "") ?? "other",
    ...(previousPath === undefined || previousPath === "" ? {} : { previousPath }),
  };
}

/** The `source` value of every check this adapter reports. */
export const STATUS_SOURCE = "commit-status";

/**
 * Maps one documented `CommitStatus` to a check. A state the reference does
 * not list becomes `unknown`, which is never treated as success. The status
 * id is returned beside it so the newest status of a context can be chosen.
 *
 * `headSha` is the commit the forge itself named for the answer (see
 * `createCheckReads`); without one the check carries none and is never
 * current. `sourceId` is the account that created the status
 * (`user:<id>`), absent when the status names no creator with an id.
 */
export function toCheckRun(
  value: unknown,
  instance: string,
  headSha?: string,
): { id: number; run: CheckRun } {
  const what = "commit status";
  const wire = asWire(value, what);
  const name = str(wire, "context", what);
  const state = str(wire, "status", what);
  const target = optStr(wire, "target_url");
  // Statuses written by the built-in CI carry a path relative to the instance.
  const url =
    target === undefined || target === ""
      ? undefined
      : target.startsWith("/")
        ? `${instance}${target}`
        : target;
  const id = optInt(wire, "id") ?? 0;
  const creator = optInt(optWire(wire, "creator") ?? {}, "id");
  const createdAt = optStr(wire, "created_at");
  const base = {
    name,
    source: STATUS_SOURCE,
    ...(url === undefined ? {} : { url }),
    ...(headSha === undefined ? {} : { headSha }),
    ...(createdAt === undefined ? {} : { createdAt }),
    ...(creator === undefined || creator <= 0 ? {} : { sourceId: `user:${String(creator)}` }),
  };
  if (state === "pending") return { id, run: { ...base, status: "queued" } };
  if (state === "running") return { id, run: { ...base, status: "in_progress" } };
  const completedAt = optStr(wire, "updated_at") ?? optStr(wire, "created_at");
  const conclusion =
    state === "success"
      ? "success"
      : state === "failure" || state === "error"
        ? "failure"
        : state === "skipped"
          ? "skipped"
          : state === "warning"
            ? "neutral"
            : "unknown";
  return {
    id,
    run: {
      ...base,
      status: "completed",
      conclusion,
      ...(completedAt === undefined ? {} : { completedAt }),
    },
  };
}

/** One documented `PullReviewComment`, reduced to what thread grouping needs. */
export interface WireReviewComment {
  readonly id: number;
  readonly reviewId: string | undefined;
  readonly path: string;
  readonly line: number | null;
  readonly author: Actor | null;
  readonly body: string;
  readonly createdAt: string | null;
  readonly updatedAt: string | null;
  readonly resolved: boolean;
  /** Who resolved the conversation, or null while it is open. */
  readonly resolver: Actor | null;
}

/** Maps the documented `PullReviewComment` object. `resolver` is set exactly when the conversation is resolved. */
export function toReviewComment(value: unknown): WireReviewComment {
  const what = "review comment";
  const wire = asWire(value, what);
  const position = optInt(wire, "position");
  const original = optInt(wire, "original_position");
  const reviewId = optInt(wire, "pull_request_review_id");
  const resolver = optActor(wire, "resolver");
  return {
    id: int(wire, "id", what),
    reviewId: reviewId === undefined ? undefined : String(reviewId),
    path: text(wire, "path"),
    line: position !== undefined && position > 0 ? position : (original ?? null),
    author: optActor(wire, "user"),
    body: text(wire, "body"),
    createdAt: optStr(wire, "created_at") ?? null,
    updatedAt: optStr(wire, "updated_at") ?? null,
    resolved: resolver !== null,
    resolver,
  };
}

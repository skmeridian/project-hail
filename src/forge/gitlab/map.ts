import { HostError, sameActor, wasEdited } from "../types.js";
import type { Actor, ChangedFile, CheckRun, Comment, EditState, Mergeability } from "../types.js";
import type { PrState, PullRequest, RepoRef, ReviewThread, ThreadReply } from "../types.js";
import { asObject, int, list, optBool, optInt, optObject, optStr, str } from "./wire.js";
import type { Wire } from "./wire.js";

/** Usernames GitLab gives the bot users behind project and group access tokens. */
const TOKEN_BOT_RE = /^(?:project|group)_\d+_bot(?:_[0-9a-z]+)?$/u;

/** True for the username pattern of an access-token bot user. */
export function isTokenBotUsername(username: string): boolean {
  return TOKEN_BOT_RE.test(username);
}

/**
 * A GitLab user object as an `Actor`. `id` is the numeric user id, which
 * survives a rename; it is left out only when the object carries none, and
 * such an actor holds no role. `isBot` is set from the `bot` member when the
 * API includes it, or from the access-token bot username pattern; otherwise
 * it is left undefined, because GitLab did not say.
 */
export function actorOf(value: unknown, what: string): Actor {
  const user = asObject(value, what);
  const login = str(user, "username", what);
  const id = optInt(user, "id");
  const bot = optBool(user, "bot") ?? (isTokenBotUsername(login) ? true : undefined);
  return {
    login,
    ...(id === undefined ? {} : { id: String(id) }),
    ...(bot === undefined ? {} : { isBot: bot }),
  };
}

function actorOrNull(value: unknown): Actor | null {
  return typeof value === "object" && value !== null ? actorOf(value, "user") : null;
}

/** `locked` is the short window while a merge is being performed: not merged yet, so still open. */
function stateOf(state: string): PrState {
  if (state === "opened" || state === "locked") return "open";
  if (state === "closed" || state === "merged") return state;
  throw new HostError("validation", "unexpected GitLab response: unknown merge request state");
}

/**
 * A merge request as a `PullRequest`. A merge request without a head commit
 * is refused (`validation`): every review and merge binds to a commit, and an
 * invented one would bind to nothing.
 */
export function pullRequestOf(value: unknown, repo: RepoRef): PullRequest {
  const mr = asObject(value, "merge request");
  const headSha = optStr(mr, "sha");
  if (headSha === undefined || headSha === "") {
    throw new HostError("validation", "the merge request has no head commit");
  }
  const mergedAt = optStr(mr, "merged_at");
  const mergeCommit = optStr(mr, "merge_commit_sha");
  return {
    // The id of the project that has the name now: what the lease is checked against.
    ref: {
      repo: { ...repo, id: String(int(mr, "target_project_id", "merge request")) },
      number: int(mr, "iid", "merge request"),
    },
    hostId: String(int(mr, "id", "merge request")),
    state: stateOf(str(mr, "state", "merge request")),
    draft: optBool(mr, "draft") ?? optBool(mr, "work_in_progress") ?? false,
    title: str(mr, "title", "merge request"),
    body: optStr(mr, "description") ?? "",
    author: actorOf(mr["author"], "merge request author"),
    headBranch: str(mr, "source_branch", "merge request"),
    headSha,
    headIsFork:
      int(mr, "source_project_id", "merge request") !==
      int(mr, "target_project_id", "merge request"),
    baseBranch: str(mr, "target_branch", "merge request"),
    labels: list(mr, "labels").filter((label): label is string => typeof label === "string"),
    requestedReviewers: list(mr, "reviewers").map((user) => actorOf(user, "reviewer")),
    updatedAt: str(mr, "updated_at", "merge request"),
    ...(mergedAt === undefined ? {} : { mergedAt }),
    ...(mergeCommit === undefined ? {} : { mergeCommit }),
    url: str(mr, "web_url", "merge request"),
  };
}

/** `detailed_merge_status` values that mean GitLab has not finished deciding. */
const UNDECIDED = new Set(["unchecked", "checking", "preparing", "approvals_syncing"]);

/**
 * Mergeability from a merge request read with `include_diverged_commits_count`.
 * While GitLab is still computing, conflicts are `unknown`, never `none`.
 * A status this adapter does not know reads as `blocked`.
 */
export function mergeabilityOf(value: unknown): Mergeability {
  const mr = asObject(value, "merge request");
  const detailed = optStr(mr, "detailed_merge_status");
  const hasConflicts = optBool(mr, "has_conflicts");
  const undecided = detailed === undefined || UNDECIDED.has(detailed);
  const conflicts =
    hasConflicts === true || detailed === "conflict"
      ? "conflicting"
      : undecided || hasConflicts === undefined
        ? "unknown"
        : "none";
  const hostVerdict = undecided
    ? "unknown"
    : detailed === "mergeable"
      ? "clean"
      : detailed === "ci_still_running"
        ? "unstable"
        : "blocked";
  const diverged = optInt(mr, "diverged_commits_count");
  return {
    conflicts,
    ...(diverged === undefined ? {} : { behindBase: diverged > 0 }),
    hostVerdict,
    ...(detailed === undefined ? {} : { raw: detailed }),
  };
}

/** One entry of the merge request diffs list. An oversized or collapsed diff has no `patch`. */
export function changedFileOf(value: unknown): ChangedFile {
  const diff = asObject(value, "diff");
  const path = str(diff, "new_path", "diff");
  const oldPath = str(diff, "old_path", "diff");
  const status =
    optBool(diff, "new_file") === true
      ? "added"
      : optBool(diff, "deleted_file") === true
        ? "removed"
        : optBool(diff, "renamed_file") === true
          ? "renamed"
          : "modified";
  const patch = optStr(diff, "diff");
  const partial = optBool(diff, "too_large") === true || optBool(diff, "collapsed") === true;
  return {
    path,
    status,
    ...(status === "renamed" ? { previousPath: oldPath } : {}),
    ...(patch === undefined || patch === "" || partial ? {} : { patch }),
  };
}

/**
 * A note as a conversation comment. The REST API reports no edit flag and no
 * editor, only `updated_at`; the shared rule therefore treats a note as
 * unedited only when both times are present and equal, and a note without
 * `updated_at` is in an unknown edit state.
 */
export function commentOf(value: unknown): Comment {
  const note = asObject(value, "note");
  const updatedAt = optStr(note, "updated_at");
  return {
    id: String(int(note, "id", "note")),
    author: actorOf(note["author"], "note author"),
    body: str(note, "body", "note"),
    createdAt: str(note, "created_at", "note"),
    ...(updatedAt === undefined ? {} : { updatedAt }),
  };
}

function humanNotes(discussion: Wire): Wire[] {
  return list(discussion, "notes")
    .map((note) => asObject(note, "note"))
    .filter((note) => optBool(note, "system") !== true);
}

/**
 * The conversation comments in a list of discussions: the notes of
 * non-resolvable discussions, without system notes, oldest first whatever
 * order GitLab listed them in. Notes that belong to a resolvable thread are
 * review threads, not comments.
 */
export function commentsOfDiscussions(discussions: readonly unknown[]): Comment[] {
  return discussions
    .map((discussion) => humanNotes(asObject(discussion, "discussion")))
    .filter((notes) => notes[0] !== undefined && optBool(notes[0], "resolvable") !== true)
    .flat()
    .map(commentOf)
    .sort(
      (a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || Number(a.id) - Number(b.id),
    );
}

/** Whether a note was changed, by its times: GitLab names no editor. */
function editState(note: Wire): EditState {
  const edited = wasEdited({
    createdAt: optStr(note, "created_at") ?? null,
    updatedAt: optStr(note, "updated_at") ?? null,
  });
  return edited === undefined ? {} : { edited };
}

/**
 * The resolvable discussions in a list, as review threads. A thread counts as
 * resolved only when every resolvable note in it is resolved, so a thread in
 * an unexpected mixed state stays unresolved.
 */
export function threadsOfDiscussions(discussions: readonly unknown[]): ReviewThread[] {
  const threads: ReviewThread[] = [];
  for (const item of discussions) {
    const discussion = asObject(item, "discussion");
    const notes = humanNotes(discussion);
    const first = notes[0];
    if (first === undefined || optBool(first, "resolvable") !== true) continue;
    const resolvable = notes.filter((note) => optBool(note, "resolvable") === true);
    const resolved = resolvable.every((note) => optBool(note, "resolved") === true);
    const position = optObject(first, "position");
    const reviewCommit = position === undefined ? undefined : optStr(position, "head_sha");
    const replies: ThreadReply[] = notes.slice(1).map((note) => ({
      id: String(int(note, "id", "note")),
      author: actorOrNull(note["author"]),
      body: str(note, "body", "note"),
      published: true,
      createdAt: str(note, "created_at", "note"),
      ...editState(note),
    }));
    threads.push({
      id: str(discussion, "id", "discussion"),
      resolved,
      ...(resolved
        ? { resolvedBy: sameActor(resolvable.map((note) => actorOrNull(note["resolved_by"]))) }
        : {}),
      path:
        position === undefined
          ? null
          : (optStr(position, "new_path") ?? optStr(position, "old_path") ?? null),
      line:
        position === undefined
          ? null
          : (optInt(position, "new_line") ?? optInt(position, "old_line") ?? null),
      author: actorOrNull(first["author"]),
      body: str(first, "body", "note"),
      createdAt: optStr(first, "created_at") ?? null,
      ...editState(first),
      ...(reviewCommit === undefined ? {} : { reviewCommit }),
      replies,
    });
  }
  return threads;
}

const QUEUED = new Set(["created", "pending", "waiting_for_resource", "preparing", "scheduled"]);
const RUNNING = new Set(["running", "canceling", "waiting_for_callback"]);

/**
 * A GitLab job, pipeline or commit status value as check progress and
 * result. A failed job that is allowed to fail is `neutral`; a manual job is
 * `action_required`; a value this adapter does not know is `unknown`, which
 * is never treated as success.
 */
export function checkStateOf(
  status: string,
  allowFailure = false,
): Pick<CheckRun, "status" | "conclusion"> {
  if (QUEUED.has(status)) return { status: "queued" };
  if (RUNNING.has(status)) return { status: "in_progress" };
  const conclusion =
    status === "success"
      ? "success"
      : status === "failed"
        ? allowFailure
          ? "neutral"
          : "failure"
        : status === "canceled"
          ? "cancelled"
          : status === "skipped"
            ? "skipped"
            : status === "manual"
              ? "action_required"
              : "unknown";
  return { status: "completed", conclusion };
}

/**
 * Commit statuses (CI jobs and external statuses alike) as `CheckRun`s, one
 * per producer and name. Each carries the commit GitLab says it is for
 * (`sha`; never the commit that was asked about) and a `sourceId` of the
 * account that created it (`user:<id>`): for a CI job that is whoever
 * started the pipeline, for an external status whoever posted it. A status
 * without either stays without, and is then never current and never matches
 * a producer-bound requirement. When one producer reports a name more than
 * once (a branch pipeline and a merge request pipeline), the status with the
 * highest id, the newest, wins.
 */
export function checkRunsOf(statuses: readonly unknown[]): CheckRun[] {
  const newest = new Map<string, { id: number; run: CheckRun }>();
  for (const item of statuses) {
    const status = asObject(item, "commit status");
    const id = int(status, "id", "commit status");
    const name = str(status, "name", "commit status");
    const author = optObject(status, "author");
    const authorId = author === undefined ? undefined : optInt(author, "id");
    const sourceId = authorId === undefined ? undefined : `user:${String(authorId)}`;
    const key = JSON.stringify([sourceId ?? null, name]);
    const previous = newest.get(key);
    if (previous !== undefined && previous.id > id) continue;
    const headSha = optStr(status, "sha")?.toLowerCase();
    const pipelineId = optInt(status, "pipeline_id");
    const url = optStr(status, "target_url");
    const completedAt = optStr(status, "finished_at");
    const createdAt = optStr(status, "created_at");
    const startedAt = optStr(status, "started_at");
    newest.set(key, {
      id,
      run: {
        name,
        ...checkStateOf(str(status, "status", "commit status"), optBool(status, "allow_failure")),
        ...(pipelineId === undefined ? {} : { pipelineId: String(pipelineId) }),
        ...(url === undefined ? {} : { url }),
        ...(completedAt === undefined ? {} : { completedAt }),
        ...(headSha === undefined || headSha === "" ? {} : { headSha }),
        ...(createdAt === undefined ? {} : { createdAt }),
        ...(startedAt === undefined ? {} : { startedAt }),
        ...(sourceId === undefined ? {} : { sourceId }),
      },
    });
  }
  return [...newest.values()].map((entry) => entry.run);
}

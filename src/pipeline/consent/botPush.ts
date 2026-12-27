/**
 * Which commits on a listed bot's pull request count as Hail's, and whether
 * the recorded changes of the branch were made by that bot or by Hail.
 * Pure: records and a branch history in, a verdict out. No login, name or
 * email is consulted. See ADR 0016.
 */
import type { BranchHistory, PullCommit } from "../../forge/types.js";
import { isFullCommitId } from "../../util/commitId.js";

/**
 * The write guard's shadow flag. A row that carries it was recorded while
 * nothing was pushed, so it never vouches for a commit.
 */
const SHADOW = "shadow";

/** Effect kinds that name a commit Hail was about to push. The same strings as the handler. */
const FIX_AUTHOR = "fix-author";
const UPDATE_PUSH = "update-push";
const RESOLVE_PUSH = "resolve-push";

const NO_RECORD =
  "this pull request has no record of that commit, and a name or an email never counts";
const SHADOW_RECORD =
  "the only record of that commit was written in shadow mode and the commit was never pushed";
const RECORD_BAD = "Hail's record of a push could not be read";
const LATE = "the changes of the branch do not reach its head yet";
const CUT_OFF = "the changes of the branch were cut off before the branch was created";
const NO_CREATED = "the changes of the branch have no record of the branch being created";
const GAP = "the changes of the branch do not follow one another";
const MISSING_ACTOR = "a change of the branch names no account";
const OTHER_KIND = "a change of the branch is of a kind that does not count";
const MERGE_KIND = "a change of the branch is a merge the code host made";
const HAIL_NO_RECORD =
  "a change of the branch was made by Hail without a record of that commit on this pull request";
const SOMEBODY = "a change of the branch was made by an account other than the listed bot";

/**
 * One stored record of a push. `head` is the commit the record is about, which
 * is not always the row's key: after a shadow row the live row is stored under
 * a different key and still carries this head.
 */
export interface PushRecord {
  readonly threadKey: string;
  readonly kind: string;
  readonly head: string | null;
  readonly state: string;
  readonly detail: Readonly<Record<string, unknown>> | null;
}

/** Commit ids sorted by what they prove. `unreadable` means a record could not be understood. */
export interface Vouched {
  readonly shas: ReadonlySet<string>;
  readonly shadow: ReadonlySet<string>;
  readonly unreadable: boolean;
}

export type CommitVerdict =
  | { readonly kind: "ok" }
  | { readonly kind: "need" }
  | { readonly kind: "foreign"; readonly detail: string }
  | { readonly kind: "unreadable"; readonly detail: string };

export type HistoryVerdict =
  | { readonly kind: "ok" }
  | { readonly kind: "need" }
  | { readonly kind: "late"; readonly detail: string }
  | { readonly kind: "foreign"; readonly detail: string }
  | { readonly kind: "unreadable"; readonly detail: string };

/**
 * The commit ids `records` let `threadKey` treat as Hail's.
 *
 * A row is written before the push. When the push is refused or never sent,
 * that id is not on the pull request, so the row matches nothing there; the
 * outcome of the push is not read. A shadow row vouches for nothing, because
 * the commit was never pushed. `fix-author` without a `commits` list vouches
 * for its head only. `update-push` and `resolve-push` vouch for the merge
 * commit alone: commits of the base that the merge brought in are not commits
 * of the pull request, and they are not added here.
 */
export function vouch(records: readonly PushRecord[], threadKey: string): Vouched {
  const shas = new Set<string>();
  const shadow = new Set<string>();
  let unreadable = false;
  for (const row of records) {
    if (row.state !== "confirmed" || row.threadKey !== threadKey) continue;
    if (row.kind !== FIX_AUTHOR && row.kind !== UPDATE_PUSH && row.kind !== RESOLVE_PUSH) continue;
    const ids = shasOf(row);
    if (ids === null) {
      unreadable = true;
      continue;
    }
    const bucket = row.detail?.[SHADOW] === true ? shadow : shas;
    for (const id of ids) bucket.add(id);
  }
  return { shas, shadow, unreadable };
}

/**
 * Whether every commit is the listed bot's, or Hail's by exact id.
 * `vouched` null means the records have not been read: a commit that is not
 * the bot's alone asks for them (`need`) and is not yet foreign.
 */
export function judgeCommits(
  commits: readonly PullCommit[],
  botId: string,
  vouched: Vouched | null,
): CommitVerdict {
  const foreign = commits.filter(
    (commit) => commit.accountIds.length === 0 || commit.accountIds.some((id) => id !== botId),
  );
  if (foreign.length === 0) return { kind: "ok" };
  if (vouched === null) return { kind: "need" };
  if (vouched.unreadable) return { kind: "unreadable", detail: RECORD_BAD };
  for (const commit of foreign) {
    if (vouched.shas.has(commit.sha)) continue;
    if (vouched.shadow.has(commit.sha)) return { kind: "foreign", detail: SHADOW_RECORD };
    return { kind: "foreign", detail: NO_RECORD };
  }
  return { kind: "ok" };
}

/**
 * Whether the branch history from its newest creation up to `headSha` was
 * made by the listed bot, or by Hail landing a recorded commit.
 *
 * A list whose newest commit is not `headSha` can simply be late, including
 * an empty list: that is asked again, and it is not a foreign push. The same
 * is not true of a list that does reach the head and was cut off, has no
 * creation, a gap, a missing account, a merge or any other kind, or an entry
 * by somebody else. A renamed branch is a new list whose only creation sits
 * at the head; earlier pushes are not in it.
 */
export function judgeHistory(
  history: BranchHistory,
  headSha: string,
  botId: string,
  selfAccountIds: readonly string[],
  vouched: Vouched | null,
): HistoryVerdict {
  const newest = history.changes[0];
  if (newest === undefined || newest.after !== headSha) return { kind: "late", detail: LATE };
  const createdAt = history.changes.findIndex((change) => change.kind === "created");
  if (createdAt < 0) {
    return { kind: "foreign", detail: history.cutOff ? CUT_OFF : NO_CREATED };
  }
  const stretch = history.changes.slice(0, createdAt + 1);
  for (let index = 0; index < stretch.length - 1; index += 1) {
    const newer = stretch[index];
    const older = stretch[index + 1];
    if (newer === undefined || older === undefined || newer.before !== older.after) {
      return { kind: "foreign", detail: GAP };
    }
  }
  let hail = false;
  for (const change of stretch) {
    if (change.actorId === undefined || change.actorId === "") {
      return { kind: "foreign", detail: MISSING_ACTOR };
    }
    if (change.kind === "other") return { kind: "foreign", detail: OTHER_KIND };
    if (change.kind === "merge") return { kind: "foreign", detail: MERGE_KIND };
    if (change.actorId === botId) continue;
    if (selfAccountIds.includes(change.actorId)) {
      if (vouched === null) {
        hail = true;
        continue;
      }
      if (vouched.unreadable) return { kind: "unreadable", detail: RECORD_BAD };
      if (!vouched.shas.has(change.after)) return { kind: "foreign", detail: HAIL_NO_RECORD };
      continue;
    }
    return { kind: "foreign", detail: SOMEBODY };
  }
  if (hail) return { kind: "need" };
  return { kind: "ok" };
}

/** The ids one row vouches for, or null when the row cannot be understood. */
function shasOf(row: PushRecord): readonly string[] | null {
  if (row.head !== null && !isFullCommitId(row.head)) return null;
  const head = row.head === null ? [] : [row.head];
  // A merge record vouches for the merge commit only, never for commits of the base.
  if (row.kind !== FIX_AUTHOR) return head;
  const field = row.detail?.["commits"];
  // Absent: an older row. The head above is the whole of what it vouches for.
  if (field === undefined) return head;
  if (!Array.isArray(field)) return null;
  const extra: string[] = [];
  for (const id of field) {
    if (typeof id !== "string" || !isFullCommitId(id)) return null;
    extra.push(id);
  }
  return [...head, ...extra];
}

import { reviewerOfSummon, SUMMON_EFFECT } from "../handlers/externalChain.js";
import { THREAD_REPLY_EFFECT, WOULD_RESOLVE_EFFECT } from "../handlers/fixAfter.js";
import { DEQUEUE_EFFECT as FIX_DEQUEUE_EFFECT } from "../handlers/fixPush.js";
import { BRANCH_DELETE_EFFECT, DEQUEUE_EFFECT } from "../handlers/mergeAfter.js";
import { MERGE_EFFECT } from "../handlers/mergeIo.js";

/** What a live run would have done on the code host. Names of a contract: `--json` prints them. */
export type StoryWriteKind =
  | "push"
  | "answer-thread"
  | "resolve-thread"
  | "ask-reviewer"
  | "merge"
  | "enqueue"
  | "dequeue"
  | "delete-branch";

/** One write that shadow mode held back. Its text, when it has one, is a comment of the story. */
export interface StoryWrite {
  readonly kind: StoryWriteKind;
  /** The commit Hail made, or the configured name of a reviewer. Null: it has no name of Hail's. */
  readonly target: string | null;
  readonly at: Date;
}

/** The fields of a held-back effect that say which write it was. */
export interface WriteRow {
  readonly kind: string;
  readonly key: string;
  readonly head: string | null;
  /** How the merge would have been made, on the row of a merge. */
  readonly mode: string | null;
}

/** The effects of shadow mode that stand for a write. A push has a row of its own, that of the fix. */
export const WRITE_EFFECTS: readonly string[] = [
  ...[THREAD_REPLY_EFFECT, WOULD_RESOLVE_EFFECT, SUMMON_EFFECT, MERGE_EFFECT],
  ...[DEQUEUE_EFFECT, FIX_DEQUEUE_EFFECT, BRANCH_DELETE_EFFECT],
];

/** Which write a held-back effect stands for, or null when it is only a text or a state. Pure. */
export function writeOf(row: WriteRow): Pick<StoryWrite, "kind" | "target"> | null {
  switch (row.kind) {
    case THREAD_REPLY_EFFECT:
      return { kind: "answer-thread", target: null };
    // One row per round. The row of the resolve itself names only the thread, and so only one commit.
    case WOULD_RESOLVE_EFFECT:
      return { kind: "resolve-thread", target: null };
    case SUMMON_EFFECT:
      return { kind: "ask-reviewer", target: reviewerOfSummon(row.key, row.head) };
    case MERGE_EFFECT:
      return { kind: row.mode === "queue" ? "enqueue" : "merge", target: null };
    case DEQUEUE_EFFECT:
    case FIX_DEQUEUE_EFFECT:
      return { kind: "dequeue", target: null };
    case BRANCH_DELETE_EFFECT:
      return { kind: "delete-branch", target: null };
    default:
      return null;
  }
}

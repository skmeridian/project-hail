import { maintains } from "./facts.js";
import type { AccountRole, Read } from "./facts.js";

/** One comment the host could put in the brief. */
export interface BriefComment {
  /** The code host's id for the comment. Not its text. */
  readonly id: string;
  readonly by: Read<AccountRole>;
  /** Whether it was never edited, or who made its last edit. */
  readonly lastEditor:
    | { readonly state: "never edited" }
    | { readonly state: "account"; readonly account: Read<AccountRole> }
    | { readonly state: "unread" };
  /** Whether the host put this comment in the brief. */
  readonly included: boolean;
}

/** A comment with what the prompt shows of it. */
export interface PlanComment extends BriefComment {
  readonly text: string;
  readonly at: string;
  readonly authorId: string;
}

/**
 * Which comments may be instructions. A comment counts only from a
 * maintainer. Maintainer comments left out are named, by id.
 */
export interface BriefRuling {
  readonly instructions: readonly string[];
  readonly leftOut: readonly string[];
  /**
   * Something that decides whether a comment counts could not be read: an
   * author's or editor's role, an id, or everything past the longest list.
   * Wait and read again; a maintainer's decision may be among them.
   */
  readonly unread: boolean;
  readonly reason: string;
}

const SCAN = 10_000;
const ID = /^[A-Za-z0-9._:-]{1,80}$/u;

const editorUnread = ({ lastEditor }: BriefComment): boolean =>
  lastEditor.state === "unread" || (lastEditor.state === "account" && !lastEditor.account.ok);

/**
 * Sorts comments into instructions and maintainer comments the brief left
 * out. Anyone else's comment is data, and an unreadable author is named
 * rather than treated as an instruction. Nothing calls this yet.
 */
export function commentBrief(comments: readonly BriefComment[]): BriefRuling {
  const instructions: string[] = [];
  const leftOut: string[] = [];
  const seen = new Set<string>();
  let unread = comments.length > SCAN;
  const count = Math.min(comments.length, SCAN);
  for (let index = 0; index < count; index += 1) {
    const comment = comments[index];
    if (comment === undefined || seen.has(comment.id)) continue;
    if (!ID.test(comment.id)) {
      unread = true;
      continue;
    }
    seen.add(comment.id);
    const authorMaintainer = comment.by.ok && maintains(comment.by.value);
    const editorMaintainer =
      comment.lastEditor.state === "never edited" ||
      (comment.lastEditor.state === "account" &&
        comment.lastEditor.account.ok &&
        maintains(comment.lastEditor.account.value));
    if (!authorMaintainer || !editorMaintainer) {
      if (!comment.by.ok || authorMaintainer) leftOut.push(comment.id);
      if (!comment.by.ok || (authorMaintainer && editorUnread(comment))) unread = true;
      continue;
    }
    if (comment.included) instructions.push(comment.id);
    else leftOut.push(comment.id);
  }
  const named =
    leftOut.length === 0
      ? "No maintainer comment was left out of the brief."
      : `Maintainer comments left out of the brief: ${leftOut.join(", ")}.`;
  const reason = unread ? `${named} A comment could not be read.` : named;
  return { instructions, leftOut, unread, reason };
}

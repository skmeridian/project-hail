import type { IssueRef, RepoRef } from "./domain.js";

/**
 * A fact the host stated, or one it did not. `known: false` means unread.
 * It is never an empty list, a false, or nobody.
 */
export type Known<T> = { readonly known: true; readonly value: T } | { readonly known: false };

export function known<T>(value: T): Known<T> {
  return { known: true, value };
}

export function unread<T = never>(): Known<T> {
  return { known: false };
}

/** One open issue from a bounded list. Editors and comments are on {@link IssueView}. */
export interface IssueSummary {
  /** Immutable repository id, or null when the host did not report one. */
  readonly repoId: string | null;
  readonly number: number;
  readonly title: string;
  /** Last host update time when the listing reports it. */
  readonly updatedAt?: string;
  /** Absent in the payload is unread. A JSON null is a known empty body. */
  readonly body: Known<string>;
  readonly state: "open" | "closed";
  /** One bad or nameless label makes the whole list unread. */
  readonly labels: Known<readonly string[]>;
}

/** One page. `next` is a cursor for the caller; the adapter does not follow it. */
export interface IssuePage {
  readonly issues: readonly IssueSummary[];
  /** Known null: the host said this is the last page. Unread: the next page could not be read. */
  readonly next: Known<string | null>;
  /** How many entries of this page had no shape that could be read. They are not in `issues`. */
  readonly unreadable: number;
}

/** Who last changed a text, and when. Either half may be unread on its own. */
export interface TextTouch {
  readonly editorId: Known<string>;
  readonly at: Known<string>;
}

/** One page of edits of an issue body. `complete` is false when an older page was not read. */
export interface BodyEditPage {
  readonly edits: readonly TextTouch[];
  readonly complete: boolean;
  readonly lastEditedAt: string | null;
}

/** Who applied a label that is still on the issue, and when. */
export interface LabelTouch {
  readonly label: string;
  readonly accountId: Known<string>;
  readonly at: Known<string>;
}

export interface IssueCommentView {
  readonly id: string;
  /** Known null means the host reports a deleted account; unread is separate. */
  readonly authorId: Known<string | null>;
  /** True when the host says the comment was edited. The editor may still be unread. */
  readonly edited: Known<boolean>;
  /** Known null means the host reports a deleted account; unread is separate. */
  readonly editorId: Known<string | null>;
  readonly editedAt: Known<string>;
  readonly createdAt: Known<string>;
  readonly text: Known<{ readonly value: string; readonly truncated: boolean }>;
  /** Hidden by a person on the code host. */
  readonly minimized: Known<boolean>;
}

export interface IssueView extends IssueSummary {
  /** The account that created the issue. Known null means it was deleted. */
  readonly authorId: Known<string | null>;
  readonly titleTouch: TextTouch;
  readonly bodyTouch: TextTouch;
  /** Every body edit on one page. Unread when that page was not read. */
  readonly bodyEdits: Known<BodyEditPage>;
  /** Every title rename. Unread unless the timeline was read to the end. */
  readonly titleRenames: Known<readonly TextTouch[]>;
  /** Unread as a whole when the label list or the history is incomplete. */
  readonly applied: Known<readonly LabelTouch[]>;
  readonly comments: readonly IssueCommentView[];
  readonly commentsNext: Known<string | null>;
  /** Issue numbers that block this one, when the host states them. */
  readonly blockedBy: Known<readonly number[]>;
  /** Why history is unread after the adapter's bounded read. */
  readonly readReason: "timeline-too-large" | null;
}

/**
 * What a read found. A pull request is not an absent issue: some hosts
 * deliver both through one number, and GitHub's issue list includes them.
 */
export type IssueRead =
  | { readonly kind: "issue"; readonly issue: IssueView }
  | { readonly kind: "pull" }
  | { readonly kind: "absent" };

export interface IssueListQuery {
  readonly label: string;
  /** Asked of the host. Pull requests are left out, so the page may be shorter. */
  readonly limit: number;
  readonly cursor?: string;
}

export interface IssueReadOptions {
  readonly commentLimit?: number;
  readonly commentCursor?: string;
}

/**
 * What the builder needs to read about an issue. Optional: present only when
 * {@link ForgeCapabilities.issueSource} is true. Part writes stay on `IssueParts`.
 */
export interface IssueSource {
  listOpen(repo: RepoRef, query: IssueListQuery): Promise<IssuePage>;
  read(issue: IssueRef, options?: IssueReadOptions): Promise<IssueRead>;
}

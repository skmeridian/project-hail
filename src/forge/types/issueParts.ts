import type { RepoRef } from "./domain.js";

/** What `IssueParts.create` is asked to open. The marker is how a crash finds the issue again. */
export interface IssuePartDraft {
  readonly title: string;
  readonly body: string;
  /** Eight to sixty-four letters, digits, dots or hyphens. It is written as `<!-- marker -->`. */
  readonly marker: string;
  /** List issues created at or after this time. The caller chooses it. */
  readonly since: Date;
}

/**
 * An issue of Hail's own that carries the marker. `duplicate` is true when
 * another of Hail's own issues carried it too: `number` is the lowest.
 * `unknown` is a list that stopped early. It is not "no issue".
 */
export type MarkerLookup =
  | {
      readonly outcome: "found";
      readonly number: number;
      readonly duplicate: boolean;
      readonly otherNumber: number | null;
    }
  | { readonly outcome: "none" }
  | { readonly outcome: "unknown" };

/**
 * `not-linked` means the host has no sub-issue route. The parent's text is
 * left alone; the caller names the parts in a comment. A missing parent is
 * not this result.
 */
export type IssuePartLink = { readonly outcome: "linked" } | { readonly outcome: "not-linked" };

export interface IssuePartCreateResult {
  readonly number: number;
  readonly duplicate: boolean;
  readonly otherNumber: number | null;
  /** `duplicate-part-<issue>` names the other issue; null when unique. */
  readonly reason: string | null;
}

/**
 * Creating the parts of an issue. Optional: present only when
 * {@link ForgeCapabilities.issueParts} is true. The split handler calls it only for stored split rows.
 *
 * `create` looks for the marker before it posts, and once more when the post's
 * outcome is unknown. `link` uses the host's sub-issue route and does not
 * edit the parent's text.
 */
export interface IssueParts {
  create(repo: RepoRef, draft: IssuePartDraft): Promise<IssuePartCreateResult>;
  /** Issues Hail itself created since `since`. A copied marker on someone else's issue does not count. */
  findByMarker(repo: RepoRef, marker: string, since: Date): Promise<MarkerLookup>;
  link(repo: RepoRef, parent: number, child: number): Promise<IssuePartLink>;
  close(repo: RepoRef, number: number): Promise<void>;
}

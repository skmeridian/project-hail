import type {
  IssueListQuery,
  IssuePage,
  IssueRead,
  IssueRef,
  IssueSource,
  RepoRef,
} from "../../src/forge/types.js";
import { known } from "../../src/forge/types.js";

/** In-memory issue reads. A fact the test did not set stays as the test set it, including unread. */
export class MemoryIssueSource implements IssueSource {
  private readonly issues = new Map<string, IssueRead>();
  private readonly lists = new Map<string, IssuePage>();

  put(ref: IssueRef, read: IssueRead): void {
    this.issues.set(MemoryIssueSource.issueKey(ref), read);
  }

  /** The page `listOpen` returns for this repository, label and cursor. */
  page(repo: RepoRef, label: string, page: IssuePage, cursor?: string): void {
    this.lists.set(`${repo.forgeId}\0${repo.slug}\0${label}\0${cursor ?? ""}`, page);
  }

  listOpen(repo: RepoRef, query: IssueListQuery): Promise<IssuePage> {
    const found = this.lists.get(
      `${repo.forgeId}\0${repo.slug}\0${query.label}\0${query.cursor ?? ""}`,
    );
    return Promise.resolve(found ?? { issues: [], next: known(null), unreadable: 0 });
  }

  read(issue: IssueRef): Promise<IssueRead> {
    return Promise.resolve(
      this.issues.get(MemoryIssueSource.issueKey(issue)) ?? { kind: "absent" },
    );
  }

  private static issueKey(ref: IssueRef): string {
    return `${ref.repo.forgeId}\0${ref.repo.slug}#${String(ref.number)}`;
  }
}

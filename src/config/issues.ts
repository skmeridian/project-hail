import type { ConfigIssue } from "./errors.js";
import { formatPath } from "./errors.js";

/**
 * Collects problems while a configuration is checked, so that one load
 * reports every problem at once. The same problem at the same path is kept
 * once: a mistake in `defaults` would otherwise repeat for every repository.
 */
export class IssueList {
  private readonly seen = new Set<string>();
  private readonly list: ConfigIssue[] = [];

  /** Records a problem at `path`. */
  add(path: readonly PropertyKey[], message: string): void {
    const issue = { path: formatPath(path), message };
    const key = `${issue.path}\u0000${message}`;
    if (this.seen.has(key)) return;
    this.seen.add(key);
    this.list.push(issue);
  }

  get empty(): boolean {
    return this.list.length === 0;
  }

  /** The problems in the order they were found. */
  all(): readonly ConfigIssue[] {
    return this.list;
  }
}

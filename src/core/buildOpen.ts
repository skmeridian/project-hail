/**
 * Whether it is safe to open a pull request for an issue that is already
 * `opening`. Pure: the row plus what the host shows. Unread is wait, never
 * create. Nothing calls this yet.
 *
 * `create` means the host has no pull request for this issue. The caller
 * pushes the branch only when `branch` is known and false. The branch name
 * and the marker are functions of the issue number alone, so the issue text
 * never decides them.
 */

/** A fact the host stated. `known: false` is unread and is never "no". */
export type HostFact<T> = { readonly known: true; readonly value: T } | { readonly known: false };

export interface SeenPull {
  readonly number: number;
  /** Whether the pull request carries this issue's marker. */
  readonly marker: HostFact<boolean>;
  readonly open: HostFact<boolean>;
}

export interface HostOpening {
  /** Whether the row's branch exists. Unread is not "absent". */
  readonly branch: HostFact<boolean>;
  /** The pull request found for this issue, known none, or unread. */
  readonly pull: HostFact<SeenPull | null>;
}

export interface OpeningMemory {
  readonly pullNumber: number | null;
}

export type PullStart =
  | { readonly action: "create" }
  | { readonly action: "adopt"; readonly number: number }
  | { readonly action: "wait" }
  | { readonly action: "stop"; readonly reason: string };

export function buildBranchName(issue: number): string {
  if (!Number.isSafeInteger(issue) || issue <= 0) {
    throw new TypeError("issue number must be a positive integer");
  }
  return `hail/issue-${String(issue)}`;
}

export function buildMarker(issue: number): string {
  if (!Number.isSafeInteger(issue) || issue <= 0) {
    throw new TypeError("issue number must be a positive integer");
  }
  return `<!-- hail-build:${String(issue)} -->`;
}

export function decidePullStart(row: OpeningMemory, host: HostOpening): PullStart {
  if (!host.pull.known) return { action: "wait" };
  const pull = host.pull.value;
  if (pull === null) {
    if (row.pullNumber !== null) return { action: "stop", reason: "recorded-pull-missing" };
    if (!host.branch.known) return { action: "wait" };
    return { action: "create" };
  }
  if (!pull.marker.known || !pull.open.known) return { action: "wait" };
  if (!pull.marker.value) return { action: "stop", reason: "foreign-pull" };
  if (!pull.open.value) return { action: "stop", reason: "pull-closed" };
  if (row.pullNumber !== null && row.pullNumber !== pull.number) {
    return { action: "stop", reason: "pull-number-differs" };
  }
  return { action: "adopt", number: pull.number };
}

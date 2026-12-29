/** Pure crash recovery for the pull request creation step of an issue build. */
export type HostFact<T> = { readonly known: true; readonly value: T } | { readonly known: false };

export interface SeenPull {
  readonly number: number;
  readonly marker: HostFact<boolean>;
  /** Author id matches Hail's account id. */
  readonly authorOwn: HostFact<boolean>;
  /** The pull request head repository is the configured repository. */
  readonly headInRepo: HostFact<boolean>;
  readonly state: HostFact<"open" | "closed" | "merged">;
}

export interface HostOpening {
  /** `null` means the branch does not exist; otherwise the observed head commit. */
  readonly branch: HostFact<{ readonly head: string } | null>;
  readonly pull: HostFact<SeenPull | null>;
}

export interface OpeningMemory {
  readonly pullNumber: number | null;
  readonly resultCommit: string | null;
}

export type PullStart =
  | { readonly action: "push" }
  | { readonly action: "create" }
  | { readonly action: "adopt"; readonly number: number }
  | { readonly action: "merged"; readonly number: number }
  | { readonly action: "ignore" }
  | { readonly action: "wait" }
  | { readonly action: "stop"; readonly reason: string };

function check(issue: number, round: number): void {
  if (!Number.isSafeInteger(issue) || issue <= 0) throw new TypeError("issue must be positive");
  if (!Number.isSafeInteger(round) || round <= 0) throw new TypeError("round must be positive");
}

export function buildBranchName(issue: number, round = 1): string {
  check(issue, round);
  return round === 1
    ? `hail/issue-${String(issue)}`
    : `hail/issue-${String(issue)}-round-${String(round)}`;
}

export function buildMarker(issue: number, round = 1): string {
  check(issue, round);
  return round === 1
    ? `<!-- hail-build:${String(issue)} -->`
    : `<!-- hail-build:${String(issue)}:round-${String(round)} -->`;
}

export function decidePullStart(row: OpeningMemory, host: HostOpening): PullStart {
  if (!host.pull.known) return { action: "wait" };
  const pull = host.pull.value;
  if (pull === null) {
    if (row.pullNumber !== null) return { action: "stop", reason: "recorded-pull-missing" };
    if (!host.branch.known) return { action: "wait" };
    if (host.branch.value === null) return { action: "push" };
    if (row.resultCommit === null) return { action: "wait" };
    return host.branch.value.head === row.resultCommit
      ? { action: "create" }
      : { action: "stop", reason: "branch-head-differs" };
  }
  // Old round pulls and pull requests from a fork or another author are not candidates.
  if (
    (pull.marker.known && !pull.marker.value) ||
    (pull.authorOwn.known && !pull.authorOwn.value) ||
    (pull.headInRepo.known && !pull.headInRepo.value)
  ) {
    return { action: "ignore" };
  }
  if (!pull.marker.known || !pull.authorOwn.known || !pull.headInRepo.known || !pull.state.known) {
    return { action: "wait" };
  }
  if (row.pullNumber !== null && row.pullNumber !== pull.number) {
    return { action: "stop", reason: "pull-number-differs" };
  }
  if (pull.state.value === "merged") return { action: "merged", number: pull.number };
  if (pull.state.value === "closed") return { action: "stop", reason: "pull-closed" };
  return { action: "adopt", number: pull.number };
}

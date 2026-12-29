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
  readonly pull: HostFact<readonly SeenPull[]>;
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

export type BuildNameAvailability = "taken" | "free" | "unread";
export type BuildNameChoice =
  | { readonly known: true; readonly round: number }
  | { readonly known: false; readonly kind: "unread" | "used" };

/** Checks at most 20 consecutive names and stops when the host cannot answer. */
export async function availableBuildRound(
  issue: number,
  firstRound: number,
  availabilityOf: (name: string) => Promise<BuildNameAvailability>,
): Promise<BuildNameChoice> {
  check(issue, firstRound);
  for (let offset = 0; offset < 20; offset += 1) {
    const round = firstRound + offset;
    if (!Number.isSafeInteger(round) || round > MAX_ROUND) return { known: false, kind: "used" };
    const answer = await availabilityOf(buildBranchName(issue, round));
    if (answer === "unread") return { known: false, kind: "unread" };
    if (answer === "free") return { known: true, round };
  }
  return { known: false, kind: "used" };
}

export function decidePullStart(row: OpeningMemory, host: HostOpening): PullStart {
  if (!host.pull.known) return { action: "wait" };
  const candidates: SeenPull[] = [];
  for (const pull of host.pull.value) {
    if (
      row.pullNumber === pull.number &&
      pull.authorOwn.known &&
      pull.authorOwn.value &&
      pull.headInRepo.known &&
      pull.headInRepo.value
    ) {
      candidates.push(pull);
      continue;
    }
    if (
      (pull.authorOwn.known && !pull.authorOwn.value) ||
      (pull.headInRepo.known && !pull.headInRepo.value)
    )
      continue;
    if (pull.marker.known && !pull.marker.value) continue;
    if (!pull.marker.known || !pull.authorOwn.known || !pull.headInRepo.known)
      return { action: "wait" };
    if (pull.marker.value) candidates.push(pull);
  }
  if (candidates.some((pull) => !pull.state.known)) return { action: "wait" };
  candidates.sort((a, b) => {
    if (row.pullNumber !== null && (a.number === row.pullNumber) !== (b.number === row.pullNumber))
      return a.number === row.pullNumber ? -1 : 1;
    const rank = (state: HostFact<"open" | "closed" | "merged">): number =>
      state.known ? { open: 0, merged: 1, closed: 2 }[state.value] : 3;
    return rank(a.state) - rank(b.state) || a.number - b.number;
  });
  const pull = candidates[0];
  if (row.pullNumber !== null) {
    // The host has the pull request we wrote down; a list without it is not complete yet.
    if (pull === undefined) return { action: "wait" };
    if (pull.number !== row.pullNumber) return { action: "stop", reason: "pull-number-differs" };
  }
  if (pull === undefined) {
    if (row.pullNumber !== null) return { action: "stop", reason: "recorded-pull-missing" };
    if (row.resultCommit === null) return { action: "stop", reason: "result-missing" };
    if (!host.branch.known) return { action: "wait" };
    if (host.branch.value === null) return { action: "push" };
    return host.branch.value.head === row.resultCommit
      ? { action: "create" }
      : { action: "stop", reason: "branch-head-differs" };
  }
  if (!pull.state.known) {
    return { action: "wait" };
  }
  if (pull.state.value === "merged") return { action: "merged", number: pull.number };
  if (pull.state.value === "closed") return { action: "stop", reason: "pull-closed" };
  return { action: "adopt", number: pull.number };
}

/** The largest number the round column holds. */
const MAX_ROUND = 2_147_483_647;

export type FirstBuildRound =
  { readonly known: true; readonly round: number } | { readonly known: false };

/** Highest round found in Hail branches or its own pull request markers, plus one. */
export function firstBuildRound(
  host: HostFact<{
    readonly branches: readonly string[];
    readonly pulls: readonly {
      readonly authorOwn: HostFact<boolean>;
      readonly marker: HostFact<string | null>;
    }[];
  }>,
  issue: number,
): FirstBuildRound {
  check(issue, 1);
  if (!host.known) return { known: false };
  const branchPattern = new RegExp(`^hail/issue-${String(issue)}(?:-round-([1-9][0-9]*))?$`, "u");
  const markerPattern = new RegExp(
    `^<!-- hail-build:${String(issue)}(?::round-([1-9][0-9]*))? -->$`,
    "u",
  );
  let highest = 0;
  let invalidRound = false;
  const seen = (match: RegExpExecArray | null): void => {
    if (match === null) return;
    const round = Number(match[1] ?? 1);
    if (!Number.isSafeInteger(round) || round > MAX_ROUND) {
      invalidRound = true;
      return;
    }
    highest = Math.max(highest, round);
  };
  for (const branch of host.value.branches) seen(branchPattern.exec(branch));
  for (const pull of host.value.pulls) {
    if (pull.authorOwn.known && !pull.authorOwn.value) continue;
    if (!pull.marker.known) return { known: false };
    const marker = pull.marker.value;
    if (marker === null) continue;
    if (!pull.authorOwn.known) return { known: false };
    seen(markerPattern.exec(marker));
  }
  const next = highest + 1;
  return invalidRound || next > MAX_ROUND ? { known: false } : { known: true, round: next };
}

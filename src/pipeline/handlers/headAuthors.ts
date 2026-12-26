/**
 * Which of Hail's agents wrote what a pull request contains, for a review by
 * an agent that must not judge its own work. The question is never "did a
 * person write this": Hail cannot know that. It is "did an agent of Hail's
 * write it", and Hail records each of its own pushes before it sends them.
 */
import type { EffectRecord } from "../../core/types.js";
import { isHostError } from "../../forge/types.js";
import type { PullCommit, PullRequest } from "../../forge/types.js";
import type { Scope } from "./common.js";
import { SHADOW_FLAG } from "./effect.js";
import { FIX_AUTHOR_EFFECT, FIX_PUSH_OUTCOME_EFFECT, UPDATE_PUSH_EFFECT } from "./fixAuthor.js";
import { FIX_PUSH_EFFECT } from "./fixPush.js";
import type { AgentStepDeps } from "./ports.js";

/**
 * - `runners`: these agents wrote some of it, all of them listed.
 * - `not-hail`: every commit was looked at and no agent of Hail's wrote one.
 *   It does not say who did: a person, or an agent a person ran by hand.
 * - `unknown`: it cannot be shown either way. `runners` still names the
 *   agents that are known, and `why` is a stable code for the log.
 */
export type HeadAuthors =
  | { readonly kind: "runners"; readonly runners: readonly string[] }
  | { readonly kind: "not-hail"; readonly runners: readonly [] }
  | { readonly kind: "unknown"; readonly runners: readonly string[]; readonly why: string };

/** What {@link decideHeadAuthors} decides from. Every row is one the store confirmed. */
export interface HeadAuthorFacts {
  readonly head: string;
  /** Every commit between the merge base and the head; null when the list could not be had whole. */
  readonly commits: readonly PullCommit[] | null;
  /** Whether Hail has this pull request on record under its present name. */
  readonly threadKnown: boolean;
  /** The author records of this pull request, and of these commits in any other. */
  readonly authored: readonly EffectRecord[];
  /** The commits whose push has a recorded outcome, and whether it arrived. */
  readonly settled: ReadonlyMap<string, boolean>;
  /** The merge commits Hail made to bring this pull request up to date with its base. */
  readonly updates: ReadonlySet<string>;
  /** Hail's own account ids. */
  readonly selfIds: readonly string[];
}

/** Adds the commits of one recorded push: from its head back to where the round began. */
function cover(row: EffectRecord, commits: readonly PullCommit[], covered: Set<string>): void {
  const start = row.detail?.["startHead"];
  const next = [row.key];
  for (let sha = next.pop(); sha !== undefined; sha = next.pop()) {
    if (sha === start || covered.has(sha)) continue;
    covered.add(sha);
    // Without a recorded start only the named commit is covered.
    if (typeof start !== "string") continue;
    next.push(...(commits.find((commit) => commit.sha === sha)?.parents ?? []));
  }
}

/**
 * Decides who wrote the pull request's commits. Pure.
 *
 * Invariants:
 * - Every agent with a push that arrived is an author, not only the last one,
 *   and also when its commit is gone from the list: a rebase or a squash gives
 *   the same work a new id.
 * - A record names the head of a push and where the push began. The commits in
 *   between are covered by it.
 * - A push without a recorded outcome whose commit is not in the list, a
 *   commit by Hail's own account that nothing records, a push without a record
 *   of its author, an incomplete list and an unrecorded pull request are
 *   `unknown`.
 * - A merge commit by Hail's account is a branch update. It has no author;
 *   what it brought in is judged by its own commits. An agent that resolves a
 *   conflict has to be recorded like a fixer.
 * - The author record of an update repeats who wrote the head before it. Where
 *   the update did not arrive it says nothing new, so it makes nothing unknown.
 */
export function decideHeadAuthors(facts: HeadAuthorFacts): HeadAuthors {
  const { head, commits, settled, selfIds } = facts;
  const listed = new Set((commits ?? []).map((commit) => commit.sha));
  const runners = new Set<string>();
  const recorded = new Set<string>();
  const covered = new Set<string>();
  let rewritten = false;
  let why: string | null = null;
  for (const row of facts.authored) {
    if (facts.updates.has(row.key) && !listed.has(row.key)) continue;
    const arrived = listed.has(row.key) || settled.get(row.key);
    if (arrived === false) continue;
    if (arrived === undefined) why ??= "push-outcome-unknown";
    recorded.add(row.key);
    if (listed.has(row.key)) cover(row, commits ?? [], covered);
    else rewritten = true;
    const names: unknown = row.detail?.["runners"];
    const ids = Array.isArray(names) ? names.filter((id) => typeof id === "string") : [];
    if (ids.length === 0) why ??= "record-names-nobody";
    for (const id of ids) runners.add(id);
  }
  for (const [sha, arrived] of settled) {
    if (arrived && !recorded.has(sha)) why ??= "push-without-author";
  }
  if (!facts.threadKnown) why ??= "thread-not-recorded";
  if (commits === null) why ??= "commits-unreadable";
  else if (!listed.has(head)) why ??= "commits-of-another-head";
  const own = (commit: PullCommit): boolean =>
    commit.accountIds.some((id) => id !== "" && selfIds.includes(id));
  const stray = (commit: PullCommit): boolean =>
    own(commit) && commit.parents.length < 2 && !covered.has(commit.sha);
  // A rebase gives recorded commits new ids; their agents are authors already.
  if (!rewritten && (commits ?? []).some(stray)) {
    why ??= "own-commit-without-record";
  }
  const known = [...runners];
  if (why !== null) return { kind: "unknown", runners: known, why };
  return known.length > 0 ? { kind: "runners", runners: known } : { kind: "not-hail", runners: [] };
}

/**
 * Reads the facts and decides. A read that may work later (a transient
 * failure, a rate limit, the store) throws, so the job comes back; a list the
 * code host cannot give whole, or an adapter without one, is `unknown`.
 */
export async function headAuthors(
  deps: AgentStepDeps,
  scope: Pick<Scope, "host" | "repo">,
  threadKey: string,
  pull: PullRequest,
): Promise<HeadAuthors> {
  const { effects, threads } = deps.kit;
  let commits: readonly PullCommit[] | null = null;
  try {
    commits = (await scope.host.prs.commits?.(pull)) ?? null;
  } catch (error) {
    if (!isHostError(error)) throw error;
    if (error.kind === "transient" || error.kind === "rate_limited") throw error;
  }
  const standing = (rows: readonly EffectRecord[]): EffectRecord[] =>
    rows.filter((row) => row.state === "confirmed" && row.detail?.[SHADOW_FLAG] !== true);
  const keys = (commits ?? []).map((commit) => commit.sha);
  const [here, elsewhere, pushed, outcomes, updates, thread] = await Promise.all([
    effects.list(FIX_AUTHOR_EFFECT, { threadKey }),
    effects.list(FIX_AUTHOR_EFFECT, { keys }),
    effects.list(FIX_PUSH_EFFECT, { threadKey }),
    effects.list(FIX_PUSH_OUTCOME_EFFECT, { threadKey }),
    effects.list(UPDATE_PUSH_EFFECT, { threadKey }),
    threads.get(threadKey),
  ]);
  const settled = new Map<string, boolean>();
  // A shadow flag here only says that the mode changed: the row still states what became of the push.
  for (const row of outcomes) {
    if (row.state === "confirmed") settled.set(row.key, row.detail?.["outcome"] === "pushed");
  }
  for (const row of standing(pushed)) settled.set(row.key, true);
  return decideHeadAuthors({
    ...{ head: pull.headSha, commits, settled },
    threadKnown: thread !== null,
    updates: new Set(updates.map((row) => row.key)),
    authored: standing([...here, ...elsewhere]),
    selfIds: deps.kit.self(scope.repo.forgeId).accountIds,
  });
}

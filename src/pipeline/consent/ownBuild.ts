/**
 * Consent on a pull request that Hail built from an issue. The maintainer who
 * opted the issue in opted this in too; Hail's own label says nothing.
 * Pure: facts in, verdict out. See ADR 0021.
 */
import type { BuildItem, BuildItemStore } from "../../core/buildItems.js";
import type {
  Actor,
  BranchHistory,
  ConsentGrant,
  PullRequest,
  RepoRef,
} from "../../forge/types.js";

/** A notice on the pull request that somebody else changed its branch. */
export interface ToldChange {
  /** The head it named. */
  readonly head: string;
  /** When it was posted, by the code host. */
  readonly at: string;
}

/** What Hail stored about the build behind a pull request. */
export interface OwnBuild {
  /** The branch it was pushed to. */
  readonly branch: string;
  /**
   * Who opted the issue in (the account id), and when, by the code host. Null
   * when the build has ended: its opt-in ended with it, and only a person's
   * own on the pull request counts.
   */
  readonly issue: { readonly optedBy: string; readonly at: string } | null;
  readonly told: readonly ToldChange[];
}

/** Whose opt-in counts, and since when. */
export interface OwnOptIn {
  readonly actor: Actor;
  readonly at: string;
  /** Whether that person gave it on the pull request itself. */
  readonly here: boolean;
}

/** What {@link ownBuildOf} reads. */
export interface OwnBuildSources {
  readonly items: Pick<BuildItemStore, "byPullNumber">;
  /** The id that stays with the repository when its name moves. */
  readonly stableId: (repo: RepoRef) => Promise<string>;
  /** The notices about changes by others on this pull request. */
  readonly toldOf: (pull: PullRequest) => Promise<readonly ToldChange[]>;
}

/**
 * The build behind a pull request, or null. The number exists in every
 * repository and a name can pass to another one, so the id decides. One that
 * is still being opened is none yet: its holds may not stand.
 */
export async function ownBuildOf(
  { items, stableId, toldOf }: OwnBuildSources,
  pull: PullRequest,
): Promise<OwnBuild | null> {
  const { repo, number } = pull.ref;
  const known = (await items.byPullNumber(repo.forgeId, number)).filter(
    ({ state }: BuildItem) => state === "open" || state === "stopped",
  );
  if (known.length === 0) return null;
  const repoId = await stableId(repo);
  const row = known.find((one) => one.repoId === repoId);
  if (row === undefined || row.branch === null) return null;
  const { state, branch, optedBy, optedAt } = row;
  if (state === "open" && optedBy === null) return null;
  return {
    branch,
    issue:
      state !== "open" || optedBy === null
        ? null
        : // Without its time no stop is older than the opt-in.
          { optedBy, at: optedAt?.toISOString() ?? "" },
    told: await toldOf(pull),
  };
}

/** Whether the build is the one behind this pull request. */
export function isBuiltAs(build: OwnBuild, pull: PullRequest): boolean {
  return !pull.headIsFork && pull.headBranch === build.branch;
}

/**
 * Who opted in: the person who set the label or said `on` last, or the
 * person behind the issue when only Hail did. Null: nobody whose word
 * counts, or the code host named nobody.
 */
export function ownOptIn(
  build: OwnBuild,
  signal: ConsentGrant | null | "none",
  isSelf: (actor: Actor) => boolean,
): OwnOptIn | null {
  const issue =
    build.issue === null
      ? null
      : { actor: { login: "", id: build.issue.optedBy }, at: build.issue.at, here: false };
  if (signal === "none") return issue;
  if (signal === null || (signal.actor.id ?? "") === "") return null;
  if (isSelf(signal.actor)) return issue;
  return { actor: signal.actor, at: signal.at, here: true };
}

/** The heads that a person was told about before they opted in again. A same second does not count as before. */
export function seenHeads(build: OwnBuild, optIn: OwnOptIn): ReadonlySet<string> {
  const at = optIn.here ? Date.parse(optIn.at) : Number.NaN;
  return new Set(build.told.filter((one) => Date.parse(one.at) < at).map(({ head }) => head));
}

export type OwnHistory =
  | { readonly kind: "ok" }
  /** Whether these accounts may opt in decides. */
  | { readonly kind: "ask"; readonly accounts: readonly string[] }
  | { readonly kind: "late" }
  /** `by` is the account id behind the change; null when nobody can be named. */
  | { readonly kind: "foreign"; readonly detail: string; readonly by: string | null };

const CUT_OFF = "the changes of the branch are not complete";
const GAP = "the changes of the branch do not follow one another";
const NOBODY = "a change of the branch names no account";
const NO_RECORD = "a change of the branch was made by Hail's account without a record of it";

/**
 * Who changed the branch since it was created. Every change is Hail's with a
 * recorded commit or somebody's who may opt in; who a commit names as its
 * author says nothing. `seen` are the heads a person was told about and then
 * opted in: such a change and all before it have been in front of them, and
 * every later one is judged by itself.
 */
export function judgeOwnHistory(
  history: BranchHistory,
  headSha: string,
  selfIds: readonly string[],
  recorded: ReadonlySet<string>,
  seen: ReadonlySet<string>,
): OwnHistory {
  const newest = history.changes[0];
  if (newest === undefined || newest.after !== headSha) return { kind: "late" };
  const accounts = new Set<string>();
  for (const [index, change] of history.changes.entries()) {
    // What lies below is covered as well, whatever the list says about it.
    if (seen.has(change.after)) break;
    const id = change.actorId ?? "";
    if (id === "") return { kind: "foreign", detail: NOBODY, by: null };
    if (!selfIds.includes(id)) accounts.add(id);
    else if (!recorded.has(change.after)) return { kind: "foreign", detail: NO_RECORD, by: id };
    if (change.kind === "created") break;
    const older = history.changes[index + 1];
    if (older === undefined) return { kind: "foreign", detail: CUT_OFF, by: null };
    if (change.before !== older.after) return { kind: "foreign", detail: GAP, by: null };
  }
  return accounts.size === 0 ? { kind: "ok" } : { kind: "ask", accounts: [...accounts] };
}

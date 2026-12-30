/** Takes away the branches of builds that ended before they had a pull request. */
import type { LeftBranch, LeftBranchEnd, PgLeftBranches } from "../../core/leftBranches.js";
import type { TickTask } from "../../core/types.js";
import type { CodeHost, RepoRef } from "../../forge/types.js";

export const LEFT_BRANCHES_TASK_ID = "build.left-branches";
/** A person may still want to look at it, and a pull request may still show up. */
const AFTER_MS = 24 * 60 * 60_000;
const MOST = 20;

/**
 * What to do with it. Pure.
 *
 * Invariant: the saved commit left Hail's machine only by Hail's own push. So
 * a branch that points at it holds nothing of anybody else, and any other tip
 * is somebody's work.
 */
export function leftBranchVerdict(
  { commit }: Pick<LeftBranch, "commit">,
  seen: { readonly tip: string | null; readonly hasPull: boolean },
): "remove" | Exclude<LeftBranchEnd, "removed"> {
  if (seen.tip === null) return "gone";
  if (seen.tip !== commit) return "moved";
  return seen.hasPull ? "has-pull-request" : "remove";
}

/**
 * Invariants:
 * - It reads the branch and the pull requests from it and into it right before
 *   the one write, and the code host itself compares the commit while it deletes.
 * - A read or a write that fails leaves the branch, and does not hold up the
 *   others. It is looked at again.
 */
export function createLeftBranchesTask(deps: {
  /** Only those where Hail may write. */
  readonly repos: readonly RepoRef[];
  readonly store: Pick<PgLeftBranches, "due" | "note">;
  readonly hostOf: (forgeId: string) => Pick<CodeHost, "repo" | "prs">;
}): TickTask {
  const { repos, store, hostOf } = deps;
  const endOf = async (left: LeftBranch): Promise<LeftBranchEnd> => {
    const { forge, repo: slug, branch, commit } = left;
    const repo: RepoRef = { forgeId: forge, slug };
    const host = hostOf(forge);
    const tip = await host.repo.branchHead(repo, branch);
    const pulls =
      tip === commit ? await host.prs.list(repo, { headBranch: branch, state: "all" }) : [];
    // Deleting a branch also closes the pull requests of others that go into it.
    const into =
      tip === commit ? await host.prs.list(repo, { baseBranch: branch, state: "open" }) : [];
    const hasPull =
      pulls.some((pull) => pull.headBranch === branch && !pull.headIsFork) ||
      into.some((pull) => pull.baseBranch === branch);
    const verdict = leftBranchVerdict(left, { tip, hasPull });
    if (verdict !== "remove") return verdict;
    await host.repo.deleteBranch(repo, branch, commit);
    return "removed";
  };
  return {
    id: LEFT_BRANCHES_TASK_ID,
    needs: [],
    async run({ clock, log, signal }) {
      const counts = { removed: 0, kept: 0, failed: 0 };
      const before = new Date(clock.now().getTime() - AFTER_MS);
      for (const left of await store.due(repos, before, MOST)) {
        if (signal.aborted) break;
        const { repo, issue, branch } = left;
        await store.note(left, null);
        try {
          const end = await endOf(left);
          await store.note(left, end);
          counts[end === "removed" ? "removed" : "kept"] += 1;
          if (end === "removed") log.event("build.branch-removed", { repo, issue, branch });
          else log.event("build.branch-kept", { repo, issue, branch, reason: end });
        } catch (error) {
          counts.failed += 1;
          const name = error instanceof Error ? error.name : "unknown";
          log.event("build.branch-unread", { repo, issue, branch, error: name });
        }
      }
      return {
        summary: `removed ${String(counts.removed)} branches without a pull request`,
        counts,
      };
    },
  };
}

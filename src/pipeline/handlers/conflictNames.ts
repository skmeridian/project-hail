/** What a conflict is called in a count and in a notice: the files, and the pull request on the other side. */
import type { ConflictFile } from "./deps.js";
import type { LaidOutConflict } from "./syncPorts.js";
import type { Update } from "./syncPush.js";

/** The code host is asked about this many commits at most, */
const MAX_COMMITS_ASKED = 10;
/** and for this long altogether. */
export const NAMING_MS = 10_000;

/**
 * The conflicted files as the governor counts them: with the name before a
 * rename, and the merged pull request that brought in the base's side.
 *
 * Invariants:
 * - That number comes from the code host's own record of a commit, never from
 *   a commit message, which anybody can write.
 * - It only helps to name things. When the code host has no such record, does
 *   not answer in time or fails, the number is left out and the job goes on.
 */
export async function nameFiles(
  { ctx, target }: Update,
  { files }: LaidOutConflict,
): Promise<ConflictFile[]> {
  const { host, pull, repo } = target;
  const numbers = new Map<string, number>();
  const commits = new Set(files.flatMap(({ broughtBy }) => broughtBy ?? []));
  const unknown = (commit: string, why: string): void => {
    ctx.log.event("resolve.other-pull-unknown", { commit, error: why });
  };
  const ask = async (commit: string): Promise<void> => {
    try {
      const found = await host.prs.mergedWith?.(repo, commit, pull.baseBranch);
      if (found !== undefined && found !== null) numbers.set(commit, found);
    } catch (error) {
      unknown(commit, error instanceof Error ? error.name : "unknown");
    }
  };
  if (host.prs.mergedWith !== undefined && commits.size > 0) {
    const asked = Promise.all([...commits].slice(0, MAX_COMMITS_ASKED).map(ask));
    let timer: { cancel(): void } | undefined;
    const late = new Promise<void>((resolve) => {
      timer = ctx.clock.setTimer(() => {
        ctx.log.event("resolve.other-pull-late", { commits: commits.size });
        resolve();
      }, NAMING_MS);
    });
    await Promise.race([asked, late]);
    timer?.cancel();
  }
  return files.map(({ path, renamedFrom, broughtBy }) => {
    const otherPr = broughtBy === undefined ? undefined : numbers.get(broughtBy);
    return {
      path,
      ...(renamedFrom === undefined ? {} : { renamedFrom }),
      ...(otherPr === undefined ? {} : { otherPr }),
    };
  });
}

/** Names the pull requests on the other side by number only: a title or a branch is somebody's text. */
export function otherSideText(files: readonly ConflictFile[]): string | null {
  const numbers = [...new Set(files.flatMap(({ otherPr }) => otherPr ?? []))];
  if (numbers.length === 0) return null;
  const named = numbers.sort((a, b) => a - b).map(String);
  const last = named.pop() ?? "";
  const list =
    named.length === 0 ? `pull request ${last}` : `pull requests ${named.join(", ")} and ${last}`;
  return `The other side of the conflict came in with ${list}.`;
}

/** Reads the files a plan names, at the commit it was made for. */
import type { CodeHost, RepoRef } from "../../forge/types.js";
import type { PlanCheckoutReader, PlanFileFact } from "./validatePlan.js";

/** A larger file is not read: no plan can be checked against it. */
export const MAX_PLAN_FILE_BYTES = 1024 * 1024;

/**
 * Asks the code host, never a checkout: an agent worked in that one, and a
 * plan stored by an earlier job has none any more.
 *
 * Invariant: `absent` only when the commit exists and has nothing there. What
 * is no text, too large, a directory or a path outside the repository is
 * `unreadable`. A read that failed throws, so the job tries again.
 */
export function createPlanFileReader(
  host: Pick<CodeHost, "repo">,
  repo: RepoRef,
  commit: string,
): PlanCheckoutReader {
  return {
    read: async (path): Promise<PlanFileFact> => {
      const unreadable: PlanFileFact = { path, kind: "unreadable", confined: false };
      if (host.repo.fileAt === undefined || !isPlain(path)) return unreadable;
      const found = await host.repo.fileAt(repo, path, commit, MAX_PLAN_FILE_BYTES);
      if (found === null) return { path, kind: "absent", confined: true };
      if (found.kind !== "text") return { ...unreadable, confined: true };
      return { path, kind: "text", text: found.text, confined: true };
    },
  };
}

/** A path inside the repository, and nothing of git's own. */
function isPlain(path: string): boolean {
  if (path === "" || /[\\\0]/u.test(path)) return false;
  return path
    .split("/")
    .every((part) => part !== "" && part !== "." && part !== ".." && part.toLowerCase() !== ".git");
}

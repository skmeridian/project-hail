/** What the build behind a pull request left open, from Hail's own record. */
import type { PullRequest } from "../../forge/types.js";
import type { Scope } from "./common.js";
import type { HandlerDeps } from "./deps.js";

/** Holds that are kept with the pull request itself. */
const PLACED = "concern";

/**
 * The kinds of proof that a pull request built by Hail still lacks, or null
 * when Hail did not build it. The gate reads this for every decision.
 *
 * Invariants:
 * - Only one by Hail's own account can be such a pull request.
 * - Also of a build that has ended: what it left open is still open.
 * - A record without its facts is an unknown proof, never none.
 */
export async function readBuildOpen(
  deps: Pick<HandlerDeps, "agentStep" | "self">,
  { host, repo }: Pick<Scope, "host" | "repo">,
  pull: PullRequest,
): Promise<readonly string[] | null> {
  const { planning } = deps.agentStep;
  const author = pull.author.id ?? "";
  if (author === "" || !deps.self(repo.forgeId).accountIds.includes(author)) return null;
  if (planning === undefined) return null;
  const rows = await planning.items.byPullNumber(repo.forgeId, pull.ref.number);
  if (rows.length === 0) return null;
  const repoId = pull.ref.repo.id ?? (await host.repo.stableId?.(repo));
  if (repoId === undefined) throw new Error("the id of the repository is not known");
  const row = rows.find((one) => one.repoId === repoId);
  if (row === undefined) return null;
  if (row.resultFacts === null) return ["unknown"];
  return [...new Set(row.resultFacts.holds.map(({ kind }) => kind))].filter(
    (kind) => kind !== PLACED,
  );
}

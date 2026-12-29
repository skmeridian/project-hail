/** Leaves a pull request alone while Hail is still opening it. */
import { RunnersPausedError } from "../../core/types.js";
import type { HandlerContext } from "../../core/types.js";
import { isHostError } from "../../forge/types.js";
import { ignore, prOf } from "./common.js";
import type { HandlerDeps } from "./deps.js";
import type { HandlerFactory } from "./registry.js";

const AGAIN_MS = 60_000;

/** Whether an issue row in `opening` names the head branch of the job's pull request. */
async function isOpening(deps: HandlerDeps, ctx: HandlerContext): Promise<boolean> {
  const { planning } = deps.agentStep;
  const pr = prOf(deps, ctx.job);
  if (pr === null || planning === undefined) return false;
  const { repo } = pr;
  // Also with building switched off: what was begun is still open. Almost always there is none.
  const begun = await planning.items.begun(repo.forgeId);
  const rows = begun.filter(({ state }) => state === "opening");
  if (rows.length === 0) return false;
  const host = deps.forges.get(repo.forgeId);
  let pull;
  try {
    pull = await host.prs.get(pr);
  } catch (error) {
    if (isHostError(error, "not_found")) return false;
    throw error;
  }
  const { headBranch, headIsFork, ref } = pull;
  if (headIsFork || !headBranch.startsWith("hail/")) return false;
  const repoId = ref.repo.id ?? (await host.repo.stableId?.(repo));
  if (repoId === undefined) return false;
  return rows.some((row) => row.repoId === repoId && row.branch === headBranch);
}

/**
 * Wraps the handler of a job about a pull request.
 *
 * Invariants:
 * - While the row of the issue is `opening` nothing is done and nothing is
 *   said, also when a person sets the label by hand: the holds may not stand
 *   yet. The first job is stored together with the row that says `open`.
 * - A comment may say `off`, so its job comes back instead of ending.
 * - Rows that cannot be read throw, and the job comes back.
 */
export const whileOpening =
  (create: HandlerFactory): HandlerFactory =>
  (deps) => {
    const handler = create(deps);
    return async (ctx) => {
      if (!(await isOpening(deps, ctx))) return handler(ctx);
      if (ctx.job.kind === "comment")
        throw new RunnersPausedError(
          "Hail is still opening the pull request",
          new Date(ctx.clock.now().getTime() + AGAIN_MS),
        );
      return ignore(ctx, "build.opening", "build-opening", "Hail is still opening it");
    };
  };

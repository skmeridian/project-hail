import { configFor } from "../../config/resolve.js";
import type { HailConfig } from "../../config/types.js";
import type { ThreadStore } from "../../core/types.js";
import { prRefFromThreadKey } from "../../forge/types.js";
import type { LoopVerdict } from "../../pipeline/handlers/deps.js";

/** The one part of the loop question the interim bound uses. Every version of the question carries it. */
export interface GovernedThread {
  readonly threadKey: string;
}

/**
 * The bound on review and fix rounds until the store-backed loop governor is
 * composed in its place (`ComposeWorkerOptions.loopGovernor`): the configured
 * `review.max_rounds`, as a stop.
 *
 * Invariant: the caller supplies no counter. Rounds are read from the thread
 * store at the moment of the question, so they survive a restart and there
 * is one count. A repository that is not configured has a limit of zero, and
 * an unreadable store rejects: neither lets a round start.
 */
export function interimGovernor(deps: {
  readonly config: HailConfig;
  readonly threads: Pick<ThreadStore, "get">;
  readonly defaultForgeId: string;
}): (question: GovernedThread) => Promise<LoopVerdict> {
  return async ({ threadKey }) => {
    const slug = prRefFromThreadKey(threadKey, deps.defaultForgeId)?.repo.slug;
    const limit = slug === undefined ? 0 : (configFor(deps.config, slug)?.review.max_rounds ?? 0);
    const rounds = (await deps.threads.get(threadKey))?.cycle ?? 0;
    if (rounds < limit) return { action: "continue" };
    return {
      action: "stop",
      reason: "max-rounds",
      detail: `the pull request reached the configured limit of ${String(limit)} rounds`,
    };
  };
}

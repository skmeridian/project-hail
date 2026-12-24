import { ReviewerSpecError } from "./shared.js";
import type { ExternalReviewer, ReviewerChain, ReviewerRegistry } from "./types.js";

/**
 * Builds the registry of configured reviewers. Two reviewers with one id are
 * refused: a chain must mean the same reviewer every time it names one.
 */
export function createReviewerRegistry(reviewers: readonly ExternalReviewer[]): ReviewerRegistry {
  const byId = new Map<string, ExternalReviewer>();
  for (const reviewer of reviewers) {
    if (byId.has(reviewer.id)) throw new ReviewerSpecError(reviewer.id, "is defined twice");
    byId.set(reviewer.id, reviewer);
  }
  return { get: (id) => byId.get(id), ids: () => [...byId.keys()] };
}

/**
 * Lists what is wrong with a chain, given the registry. Empty when the chain
 * is usable. Run at start-up so a chain that could never approve is reported
 * before any pull request waits on it.
 */
export function chainProblems(chain: ReviewerChain, registry: ReviewerRegistry): string[] {
  const problems: string[] = [];
  const ids = chain.reviewers;
  if (ids.length === 0) problems.push("the chain has no reviewers");
  if (new Set(ids).size !== ids.length) problems.push("the chain lists a reviewer twice");
  for (const id of new Set(ids)) {
    if (registry.get(id) === undefined) problems.push(`reviewer "${id}" is not defined`);
  }
  if (
    chain.mode === "quorum" &&
    (!Number.isInteger(chain.quorum) || chain.quorum < 1 || chain.quorum > ids.length)
  ) {
    problems.push(`quorum must be between 1 and ${String(ids.length)}`);
  }
  return problems;
}

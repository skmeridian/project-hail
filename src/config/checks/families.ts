import { reviewStagesOf } from "../reviewStages.js";
import { formatPath, type ConfigIssue } from "../errors.js";
import { failoverIds } from "../seats.js";
import type { FailoverEntry } from "../schema/agents.js";
import type { HailConfig } from "../types.js";

/**
 * The agents that may end up in a seat: its own, or only the pinned one, its
 * failover, and every agent a `when` rule names. A rule's agents can run even
 * when the seat is pinned.
 */
export function able(seat: {
  readonly agents: readonly string[];
  readonly failover: readonly FailoverEntry[];
  readonly pinned?: string | undefined;
  readonly when?:
    | readonly {
        readonly agents?: readonly string[] | undefined;
        readonly failover?: readonly FailoverEntry[] | undefined;
      }[]
    | undefined;
}): string[] {
  const first = seat.pinned === undefined ? seat.agents : [seat.pinned];
  const ruled = (seat.when ?? []).flatMap((rule) => [
    ...(rule.agents ?? []),
    ...failoverIds(rule.failover ?? []),
  ]);
  return [...new Set([...first, ...failoverIds(seat.failover), ...ruled])];
}

const sameFamily = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/**
 * What `hail config check` says about the model families behind the external
 * reviewers and the fixer of each repository.
 *
 * Only the operator knows them, so nothing is guessed from a product, an
 * adapter or a model name: a family nobody wrote down is "cannot tell". That
 * is said only where one is written down, because otherwise nobody asked. A
 * reviewer that answers with native reviews is taken for people. These are
 * notes: no rule of Hail depends on a family.
 */
export function familyNotes(config: HailConfig): ConfigIssue[] {
  const notes: ConfigIssue[] = [];
  const familyOf = (agent: string): string | undefined => config.agents[agent]?.family;
  for (const repo of Object.values(config.repos)) {
    const { fix } = repo.roles;
    if (repo.mode === "off" || !repo.fix.enabled || fix === undefined) continue;
    if (reviewStagesOf(repo).external === "off") continue;
    const fixers = able(fix).map(familyOf);
    for (const id of repo.external_review.reviewers) {
      const reviewer = config.reviewers[id];
      if (reviewer === undefined || reviewer.type === "native-review") continue;
      const own = reviewer.type === "agent" ? able(reviewer).map(familyOf) : [reviewer.family];
      const known = (families: readonly (string | undefined)[]): string[] =>
        families.filter((family) => family !== undefined);
      if (known([...fixers, ...own]).length === 0) continue;
      const shared = known(own).find((a) => known(fixers).some((b) => sameFamily(a, b)));
      const path = formatPath(["repos", repo.slug, "external_review", "reviewers"]);
      if (shared !== undefined) {
        notes.push({
          path,
          message: `${id} and the fixer can both be of the model family ${shared}, so they may miss the same things`,
        });
      } else if ([...fixers, ...own].includes(undefined)) {
        notes.push({
          path,
          message: `cannot tell whether ${id} and the fixer are of different model families: set family on every agent and reviewer involved`,
        });
      }
    }
  }
  return notes;
}

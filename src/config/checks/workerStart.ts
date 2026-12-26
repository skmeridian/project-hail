import { formatPath, type ConfigIssue } from "../errors.js";
import { routeRepo } from "../resolve.js";
import { agentReviewersOf } from "../reviewStages.js";
import type { HailConfig } from "../types.js";

type Enforcement = "prompt-only" | "tool-policy" | "sandboxed";

const ENFORCEMENT_ORDER: readonly Enforcement[] = ["prompt-only", "tool-policy", "sandboxed"];

/**
 * The weakest enforcement a role that writes a workspace (`fix`, `resolve`)
 * accepts in any served repository. A role that states none accepts anything,
 * which is the weakest answer. Null when no served repository has such a role.
 */
export function weakestWriteEnforcement(config: HailConfig): Enforcement | null {
  let weakest: Enforcement | null = null;
  for (const [slug, { roles }] of Object.entries(config.repos)) {
    if (routeRepo(config, slug) === "drop") continue;
    for (const role of [roles.fix, roles.resolve]) {
      if (role === undefined) continue;
      const level = role.min_enforcement ?? "prompt-only";
      if (
        weakest === null ||
        ENFORCEMENT_ORDER.indexOf(level) < ENFORCEMENT_ORDER.indexOf(weakest)
      ) {
        weakest = level;
      }
    }
  }
  return weakest;
}

/** The one problem a worker may start with, while it still has merge-queue entries to take out. */
export const SERVES_NOTHING =
  "this instance serves no repository (see routing.owned_repos and repos.*.mode)";

/**
 * Every reason in the configuration itself why `hail worker` does not start.
 *
 * Invariant: the one answer for `hail config check` and for the start of a
 * worker, so that a file the check accepts is not refused later for something
 * that could be read in it. What needs a look at the machine (a directory, a
 * variable, a program) is not judged here.
 *
 * @param agentJobs whether the worker takes jobs that need a checkout
 *   (`--capabilities agent`). The check asks for that one, because no review
 *   and no fix runs without it.
 */
export function workerStartProblems(config: HailConfig, agentJobs: boolean): ConfigIssue[] {
  const problems: ConfigIssue[] = [];
  const add = (path: readonly PropertyKey[], message: string): void => {
    problems.push({ path: formatPath(path), message });
  };
  if (config.routing.instance_id === undefined) {
    add(
      ["routing", "instance_id"],
      "is required to run a worker: a name that stays the same across restarts and differs " +
        "from every other instance sharing the database",
    );
  }
  if (agentJobs) {
    for (const key of ["root", "host_root"] as const) {
      if (config.workspace[key] !== undefined) continue;
      add(
        ["workspace", key],
        "is required for a worker with --capabilities agent. workspace.root and " +
          "workspace.host_root are two existing directories, neither inside the other",
      );
    }
    const enforcement = weakestWriteEnforcement(config);
    // Agents run as the worker's own account, and the worker has to write its host root.
    if (
      enforcement !== null &&
      enforcement !== "sandboxed" &&
      !config.workspace.accept_detection_only
    ) {
      add(
        ["workspace", "accept_detection_only"],
        "is false. Agents that write (roles fix and resolve) run as the worker's own account, so such " +
          "an agent could change what Hail keeps in workspace.host_root. The safer way is an agent " +
          "with a sandbox and min_enforcement: sandboxed on these roles; this build cannot run " +
          "agents under an account of their own. Set this to true only to accept that Hail notices " +
          "such a change afterwards and does not prevent it",
      );
    }
  }
  const routes = Object.keys(config.repos).map((slug) => [slug, routeRepo(config, slug)] as const);
  if (routes.every(([, route]) => route === "drop")) {
    add([], SERVES_NOTHING);
  }
  for (const [slug, route] of routes) {
    const repo = config.repos[slug];
    const kind = repo === undefined ? undefined : config.forges[repo.forge]?.kind;
    if (route !== "drop" && repo?.instructions.file !== undefined && kind !== "github") {
      add(
        ["repos", slug, "instructions", "file"],
        `is set, and Hail cannot read a file from ${String(kind)} yet. Take it out`,
      );
    }
    for (const id of repo === undefined || route === "drop" ? [] : agentReviewersOf(config, repo)) {
      add(
        ["reviewers", id, "type"],
        `is agent, and ${slug} uses this reviewer. This build cannot run an agent as an external ` +
          "reviewer yet. Take it out of external_review.reviewers there, or set review.external: off",
      );
    }
    if (route !== "live") continue;
    add(
      ["repos", slug, "mode"],
      "is live, and this build runs shadow mode only: the worker does not yet have everything " +
        "a live run needs (see docs/deployment.md). Set mode: shadow",
    );
  }
  return problems;
}

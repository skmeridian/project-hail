import { formatPath, type ConfigIssue } from "../errors.js";
import { routeRepo } from "../resolve.js";
import type { AccountEntry, HailConfig, RepoConfig } from "../types.js";

const ROLES = ["operator", "maintainer", "contributor"] as const;

/** The numeric App id configured for the repository's forge, when it can be read without the network. */
function appIdOf(config: HailConfig, repo: RepoConfig): number | null {
  const auth = config.forges[repo.forge]?.auth;
  if (auth === undefined || auth.type !== "app" || typeof auth.app_id !== "number") return null;
  return auth.app_id;
}

/** The first role whose user list holds this account id, or null. */
function roleOf(repo: RepoConfig, id: string): (typeof ROLES)[number] | null {
  for (const role of ROLES) {
    if (repo.authz.roles[role].users.some((account) => account.id === id)) return role;
  }
  return null;
}

/**
 * Why a repository's `trust.bot_authors` keeps a worker from starting.
 * An empty list is not a problem and changes nothing. The one place that
 * decides this, so `hail config check` and the start of a worker agree.
 */
export function botAuthorProblems(config: HailConfig): ConfigIssue[] {
  const problems: ConfigIssue[] = [];
  for (const [slug, repo] of Object.entries(config.repos)) {
    if (repo === undefined || repo.trust.bot_authors.length === 0) continue;
    if (routeRepo(config, slug) === "drop") continue;
    const forge = config.forges[repo.forge];
    if (routeRepo(config, slug) === "live") {
      problems.push({
        path: formatPath(["repos", slug, "mode"]),
        message:
          "is live and trust.bot_authors is not empty. This is for shadow mode until it was tried. Set mode: shadow",
      });
    }
    const appId = appIdOf(config, repo);
    repo.trust.bot_authors.forEach((account: AccountEntry, index) => {
      const path = formatPath(["repos", slug, "trust", "bot_authors", index]);
      if (forge !== undefined && account.id === forge.bot_id) {
        problems.push({
          path,
          message: `is Hail's own account (${account.id}). A listed bot is another account; Hail's own writes are never an author it works for`,
        });
      }
      const role = roleOf(repo, account.id);
      if (role !== null) {
        problems.push({
          path,
          message:
            `also holds the ${role} role. An account in trust.bot_authors is not a person: it can opt nothing in and its text is trusted nowhere. ` +
            "Take it out of the role, or out of trust.bot_authors",
        });
      }
      if (appId !== null && account.id === String(appId)) {
        problems.push({
          path,
          message:
            "is the id of an App (auth.app_id), not the id of that App's bot user. The bot user is a different account",
        });
      }
    });
  }
  return problems;
}

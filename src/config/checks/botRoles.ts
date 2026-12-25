import { formatPath, type ConfigIssue } from "../errors.js";
import { accountOf, type HailConfig, type RepoConfig } from "../types.js";

const ROLES = ["contributor", "maintainer", "operator"] as const;

/** The accounts of a forge that Hail knows to be bots: its own and every foreign one. A role never holds for them. */
export function knownBotIds(config: HailConfig, forgeId: string): ReadonlySet<string> {
  const forge = config.forges[forgeId];
  if (forge === undefined) return new Set();
  return new Set([forge.bot_id, ...forge.foreign_bots.map((entry) => accountOf(entry).id)]);
}

/** One warning per account that a repository gives a role and its forge lists as a bot. */
export function botRoleWarnings(config: HailConfig): ConfigIssue[] {
  return Object.values(config.repos).flatMap((repo) => {
    if (repo.mode === "off") return [];
    const bots = knownBotIds(config, repo.forge);
    return ROLES.flatMap((role) =>
      repo.authz.roles[role].users
        .filter(({ id }) => bots.has(id))
        .map(({ id }) => ({
          path: rolePath(repo, role),
          message:
            `gives the account ${id} a role that it never holds: it is bot_id or one of foreign_bots of ` +
            `forges.${repo.forge}, and Hail takes no opt-in and no command from a bot. ` +
            "Take it out of one of the two lists",
        })),
    );
  });
}

/** Where the accounts of a role are written. `trust` is shorthand for two of them, and most files use it. */
export function rolePath(repo: Pick<RepoConfig, "slug">, role: (typeof ROLES)[number]): string {
  const shorthand = { contributor: "command_authors", maintainer: "maintainers", operator: null };
  const short = shorthand[role];
  return formatPath(
    short === null
      ? ["repos", repo.slug, "authz", "roles", role, "users"]
      : ["repos", repo.slug, "trust", short],
  );
}

import { isListedBot } from "../../util/botAccounts.js";
import type { BotAccounts } from "../../util/botAccounts.js";
import { formatPath, type ConfigIssue } from "../errors.js";
import { accountOf } from "../types.js";
import type { AccountInput, HailConfig, RepoConfig } from "../types.js";

const ROLES = ["operator", "maintainer", "contributor"] as const;

/** Each account that is a bot of the repository's forge and holds a role there as well: its id, and the first place. */
function overlaps(config: HailConfig, repo: RepoConfig): { id: string; bot: string; at: string }[] {
  const forge = config.forges[repo.forge];
  if (forge === undefined || repo.mode === "off") return [];
  const listed = (accounts: readonly AccountInput[]): BotAccounts => ({
    ids: accounts.map((entry) => accountOf(entry).id),
    logins: accounts.flatMap((entry) => accountOf(entry).login ?? []),
  });
  const lists = {
    bot_id: { ids: [forge.bot_id], logins: [forge.bot_login ?? ""] },
    foreign_bots: listed(forge.foreign_bots),
  };
  return ROLES.flatMap((role) =>
    repo.authz.roles[role].users.flatMap((account, index) => {
      const list = (["bot_id", "foreign_bots"] as const).find((name) =>
        isListedBot(account, lists[name]),
      );
      if (list === undefined) return [];
      const at = formatPath(["repos", repo.slug, "authz", "roles", role, "users", index]);
      return [{ id: account.id, bot: formatPath(["forges", repo.forge, list]), at }];
    }),
  );
}

/**
 * One warning per account that is listed as a bot and as a person, naming the
 * first place and how many repositories have it.
 *
 * Such an account counts as a bot: nobody can tell the word of a person from
 * the word of a program that works from the same account. The person behind it
 * would find that nothing they do counts, and nothing else says why. `hail
 * config check` and the start of a worker both say so.
 */
export function botsAsPeopleWarnings(config: HailConfig): ConfigIssue[] {
  const seen = new Map<string, { bot: string; at: string; repos: Set<string> }>();
  for (const repo of Object.values(config.repos)) {
    for (const { id, bot, at } of overlaps(config, repo)) {
      const key = JSON.stringify([bot, id]);
      const first = seen.get(key) ?? { bot, at, repos: new Set<string>() };
      first.repos.add(repo.slug);
      seen.set(key, first);
    }
  }
  return [...seen].map(([key, { bot, at, repos }]) => {
    const [, id] = JSON.parse(key) as [string, string];
    const more = repos.size === 1 ? "" : ` (and in ${String(repos.size - 1)} more repositories)`;
    return {
      path: at,
      message:
        `gives a role to the account ${id}${more}, which ${bot} lists as a bot, by id or by login (trust.maintainers fills the same list of people). It counts as a bot: ` +
        "the person behind it cannot opt a pull request in, approve a merge, give a command or answer a review thread, " +
        "and Hail does not work on that person's pull requests. " +
        "Give the bot an account of its own, or let the person act from another account",
    };
  });
}

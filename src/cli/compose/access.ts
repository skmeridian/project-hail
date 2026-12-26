import type { CommandPolicy } from "../../authz/command.js";
import { buildPermissionMatrix, higherRole } from "../../authz/matrix.js";
import type { CommandRateLimits } from "../../authz/rateLimit.js";
import { isBotIdentity } from "../../authz/roles.js";
import type { OutsidePrPolicy, RoleSources, TeamGrant } from "../../authz/types.js";
import { accountOf } from "../../config/types.js";
import type { AccountEntry, ForgeConfig, HailConfig, RepoConfig } from "../../config/types.js";
import { isListedBot } from "../../forge/types.js";
import type { Actor, BotAccounts, PermissionLookup } from "../../forge/types.js";
import type { OptInByRole } from "../../pipeline/consent/index.js";
import type { TrustPolicy } from "../../pipeline/trust.js";
import { parseDuration } from "../../util/duration.js";

/** Everything the authorization module needs for one repository. */
export interface AuthzOptions {
  readonly command: CommandPolicy;
  readonly rateLimits: CommandRateLimits;
  readonly outsidePrs: OutsidePrPolicy;
  /** Whether a refused command gets one terse notice per account and pull request, or none. */
  readonly denialNotice: "once" | "silent";
}

const GRANTABLE = ["contributor", "maintainer", "operator"] as const;
const ids = (accounts: readonly AccountEntry[]): string[] => accounts.map((account) => account.id);

function forgeOf(config: HailConfig, repo: RepoConfig): ForgeConfig {
  const forge = config.forges[repo.forge];
  if (forge === undefined) throw new Error(`repository ${repo.slug} names an unknown forge`);
  return forge;
}

/**
 * The bot's own account ids on a forge: the one identity "written by Hail"
 * is proved against, by id. Empty for a forge that is not configured, so
 * nothing is ever taken for the bot's own work there.
 *
 * Invariant: the only place the bot's identity is built. Foreign bots are
 * not the bot; see {@link botAccounts} for the wider "never a source of
 * commands" list.
 */
export function ownAccountIds(forge: ForgeConfig | undefined): string[] {
  return forge === undefined ? [] : [forge.bot_id];
}

/**
 * The account ids that are never a source of commands or trust on a forge:
 * the bot's own account and every listed foreign bot. Ids only; a login is
 * never turned into an id here or anywhere else.
 */
export function botAccounts(forge: ForgeConfig): AccountEntry[] {
  const own: AccountEntry =
    forge.bot_login === undefined
      ? { id: forge.bot_id }
      : { id: forge.bot_id, login: forge.bot_login };
  return [own, ...forge.foreign_bots.map(accountOf)];
}

/** {@link botAccounts} as two plain lists. A login is there only where the operator wrote one. */
export function listedBots(forge: ForgeConfig): BotAccounts {
  const accounts = botAccounts(forge);
  return { ids: ids(accounts), logins: accounts.flatMap(({ login }) => login ?? []) };
}

/**
 * Accounts that hold no role and are never a source of commands: Hail, the
 * foreign bots, and `trust.bot_authors`. A listed bot author is matched by
 * id only. The login beside one is for people reading the file.
 */
export function distrustedAccounts(config: HailConfig, repo: RepoConfig): BotAccounts {
  const bots = listedBots(forgeOf(config, repo));
  const extra = repo.trust.bot_authors.map((account) => account.id);
  return { ids: [...new Set([...bots.ids, ...extra])], logins: bots.logins };
}

/**
 * Who is a trusted person of a repository: the maintainers the operator
 * lists, by account id, without any account that is also a listed bot. The
 * same people whose pull requests may be opted in, who may opt one in, and
 * whose reply answers a review thread.
 */
export function trustedPeople(config: HailConfig, repo: RepoConfig): (actor: Actor) => boolean {
  const trusted = new Set(trustedPeopleIds(config, repo));
  const bots = distrustedAccounts(config, repo);
  return (actor) => trusted.has(actor.id ?? "") && !isListedBot(actor, bots);
}

/** The account ids behind {@link trustedPeople}. */
export function trustedPeopleIds(config: HailConfig, repo: RepoConfig): string[] {
  const bots = distrustedAccounts(config, repo);
  return ids(repo.authz.roles.maintainer.users).filter((id) => !bots.ids.includes(id));
}

/**
 * Who may opt a pull request in besides the listed maintainers: whoever the
 * code host itself says, now, holds `maintain` or `admin` on the repository.
 * Undefined unless `authz.forge_permission` is on and the host can be asked.
 *
 * Invariants:
 * - `write` and less never opt in, whatever role the mapping gives them, and
 *   a mapping or a permission matrix that asks for more takes the right away.
 * - A listed bot and a blocked account never opt in, and are not asked about.
 * - Whose pull requests Hail acts on is not decided here: the author has to
 *   be a listed maintainer in every case.
 * - A read that failed throws. It is never an answer.
 */
export function optInByRole(
  { sources, matrix }: CommandPolicy,
  lookup: PermissionLookup | undefined,
): OptInByRole | undefined {
  const roles = sources.forgePermission;
  if (roles === null || lookup === undefined) return undefined;
  return async (repo, actor) => {
    if (isBotIdentity(actor, sources) || sources.blocked.includes(actor.id)) return false;
    const level = await lookup.permissionOf(repo, actor);
    if (level !== "maintain" && level !== "admin") return false;
    return higherRole(roles[level], matrix["opt-in"]) === roles[level];
  };
}

/**
 * Maps a repository's `authz` (with the `trust` shorthand already folded in)
 * onto the authorization module's options. Pure.
 *
 * Invariants: role sources carry account ids exactly as the operator wrote
 * them, never a login and never an id looked up from one; the matrix goes
 * through `buildPermissionMatrix`, so a configuration that would open a
 * guarded action is refused here too rather than trusted because the loader
 * accepted it.
 *
 * @throws {Error} naming the problems when the permission matrix is not acceptable.
 */
export function toAuthzOptions(config: HailConfig, repo: RepoConfig): AuthzOptions {
  const { authz } = repo;
  const { matrix, problems } = buildPermissionMatrix(authz.permissions);
  if (problems.length > 0) {
    throw new Error(`authz.permissions of ${repo.slug}: ${problems.join("; ")}`);
  }
  const teams: TeamGrant[] = GRANTABLE.flatMap((role) =>
    authz.roles[role].teams.map((team) => ({ team, role })),
  );
  const levels = authz.forge_permission;
  const forgePermission: RoleSources["forgePermission"] = levels.enabled
    ? {
        admin: levels.admin,
        maintain: levels.maintain,
        write: levels.write,
        triage: levels.triage,
        read: levels.read,
        none: "none",
      }
    : null;
  const bots = distrustedAccounts(config, repo);
  const sources: RoleSources = {
    users: {
      contributor: ids(authz.roles.contributor.users),
      maintainer: ids(authz.roles.maintainer.users),
      operator: ids(authz.roles.operator.users),
    },
    blocked: ids(authz.blocked),
    botIds: bots.ids,
    botLogins: bots.logins,
    forgePermission,
    teams,
  };
  const limit = (value: { readonly max: number; readonly window: string }) => ({
    max: value.max,
    windowMs: parseDuration(value.window),
  });
  return {
    command: { sources, matrix, edited: authz.edited_commands },
    rateLimits: {
      perActor: limit(authz.rate_limits.per_actor),
      perPr: limit(authz.rate_limits.per_pr),
    },
    outsidePrs: authz.fork_policy,
    denialNotice: authz.denial_notice,
  };
}

/**
 * Maps a repository's maintainers and its forge's bot accounts onto the
 * pipeline's trust policy. Every entry carries its id, so the pipeline
 * matches by id and the login (empty when none was written) matches nothing.
 */
export function toTrustPolicy(config: HailConfig, repo: RepoConfig): TrustPolicy {
  const ref = (account: AccountEntry) => ({ id: account.id, login: account.login ?? "" });
  const bots = new Set(repo.trust.bot_authors.map((account) => account.id));
  return {
    trustedAuthors: repo.authz.roles.maintainer.users
      .filter((account) => !bots.has(account.id))
      .map(ref),
    selfAccounts: botAccounts(forgeOf(config, repo)).map(ref),
  };
}

/**
 * The account ids of every external reviewer the repository lists, whether
 * its stage is required, advisory or off: a thread from any of them holds the
 * merge, so the fixer has to be able to read it. A reviewer without accounts
 * (a status check) adds none, and Hail's own account is never one.
 */
export function externalReviewerIds(config: HailConfig, repo: RepoConfig): string[] {
  const listed = repo.external_review.reviewers.flatMap((name) => {
    const reviewer = config.reviewers[name];
    return reviewer !== undefined && "accounts" in reviewer ? reviewer.accounts : [];
  });
  const own = ownAccountIds(forgeOf(config, repo));
  return [...new Set(listed.map((entry) => accountOf(entry).id))].filter((id) => !own.includes(id));
}

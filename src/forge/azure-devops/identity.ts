import type { Actor, ForgeIdentity, GitCredentials, Identity, PushCredentials } from "../types.js";
import type { RateBudget, RepoRef, TokenProvider } from "../types.js";
import type { AdoClient } from "./client.js";
import { actorOf } from "./mappers.js";
import type { AdoLoginSource } from "./mappers.js";

/**
 * The account Hail acts as. Configured rather than looked up, because the
 * documented REST reference has no "who am I" call that also works for a
 * service principal. The id is the identity id the service uses for reviewers
 * and votes.
 */
export interface AdoAccount {
  readonly id: string;
  /** The sign-in name the service shows for the account, when it has one. */
  readonly uniqueName?: string;
}

/** Git user name sent with a token; Azure Repos ignores it but an empty one confuses some git versions. */
const GIT_USERNAME = "hail";

/**
 * Identity for one Azure DevOps instance. `isSelf` accepts the account's id
 * and its sign-in name in any letter case, so the bot recognises its own
 * comments and votes whichever login form is configured.
 *
 * `isBotAccount` compares account ids: an account that carries an id is the
 * bot exactly when that id is the bot's, whatever its sign-in name says. Only
 * an account without an id is compared by login.
 */
export class AdoIdentity implements Identity {
  constructor(
    private readonly accounts: { bot: AdoAccount; operator?: AdoAccount },
    private readonly loginSource: AdoLoginSource,
    private readonly tokens: TokenProvider,
    private readonly client: AdoClient,
  ) {}

  whoami(as: ForgeIdentity = "bot"): Promise<Actor> {
    const account = as === "operator" ? this.accounts.operator : this.accounts.bot;
    if (account === undefined) {
      return Promise.reject(new TypeError("no operator account is configured for this forge"));
    }
    const actor = actorOf(account, this.loginSource);
    return Promise.resolve(as === "bot" ? { ...actor, isBot: true } : actor);
  }

  isSelf(login: string): boolean {
    const wanted = login.toLowerCase();
    if (wanted === "") return false;
    const bot = this.accounts.bot;
    return wanted === bot.id.toLowerCase() || wanted === bot.uniqueName?.toLowerCase();
  }

  isBotAccount(actor: Actor): boolean {
    if (actor.isBot === true) return true;
    const id = (actor.id ?? "").trim().toLowerCase();
    return id === "" ? this.isSelf(actor.login) : id === this.accounts.bot.id.trim().toLowerCase();
  }

  async gitCredentials(repo: RepoRef, as: ForgeIdentity = "bot"): Promise<GitCredentials> {
    const token = await this.tokens.token({ repo, identity: as });
    return {
      username:
        token.username === undefined || token.username === "" ? GIT_USERNAME : token.username,
      password: token.value,
      ...(token.expiresAt === undefined ? {} : { expiresAt: token.expiresAt }),
    };
  }

  /** One token kind: the same token, marked for pushing. The write guard withholds it outside live. */
  async pushCredentials(repo: RepoRef, as: ForgeIdentity = "bot"): Promise<PushCredentials> {
    return { ...(await this.gitCredentials(repo, as)), use: "push" };
  }

  rateBudget(): Promise<RateBudget[]> {
    const budget = this.client.lastBudget();
    return Promise.resolve(budget === null ? [] : [budget]);
  }
}

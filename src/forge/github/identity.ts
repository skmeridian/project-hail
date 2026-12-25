import type { Actor, ForgeIdentity, GitCredentials, Identity, PushCredentials } from "../types.js";
import type { RateBudget, RepoRef, TokenProvider } from "../types.js";
import type { GitHubApi } from "./api.js";
import { at, isRecord, optInt, reqInt, reqRecord, reqString } from "./json.js";
import { canonicalLogin } from "./types.js";

/** Configuration of the GitHub {@link Identity}. */
export interface GitHubIdentityOptions {
  readonly api: GitHubApi;
  /** Source of the credentials `gitCredentials` hands to host-side `git`. */
  readonly tokens: TokenProvider;
  /** Logins known to be the bot's own, in any spelling. `whoami` adds what it learns. */
  readonly selfLogins?: readonly string[];
}

const VIEWER_QUERY = `query { viewer { __typename login databaseId } }`;

/**
 * Builds the identity service.
 *
 * - `whoami` asks GitHub; it works for a personal token and for an App
 *   installation token alike.
 * - `isSelf` compares canonical logins, so `name` and `name[bot]` are one
 *   account. It is true only for configured logins and for answers `whoami`
 *   already gave for the bot identity.
 * - `gitCredentials` is for the host's own `git` process; nothing here ever
 *   reaches an agent.
 */
export function createIdentity(options: GitHubIdentityOptions): Identity {
  const { api, tokens } = options;
  const self = new Set((options.selfLogins ?? []).map(canonicalLogin).filter((l) => l !== ""));

  return {
    async whoami(as: ForgeIdentity = "bot"): Promise<Actor> {
      const data = await api.graphql(VIEWER_QUERY, {}, { identity: as });
      const viewer = reqRecord(data, "viewer", "GitHub response");
      const login = reqString(viewer, "login", "GitHub response");
      if (as === "bot") self.add(canonicalLogin(login));
      const id = optInt(viewer, "databaseId", "GitHub response");
      return {
        login,
        ...(id === undefined ? {} : { id: String(id) }),
        isBot: viewer["__typename"] === "Bot" || login.endsWith("[bot]"),
      };
    },

    isSelf(login: string): boolean {
      return self.has(canonicalLogin(login));
    },

    isBotAccount(actor: Actor): boolean {
      return actor.isBot === true || actor.login.endsWith("[bot]");
    },

    async gitCredentials(repo: RepoRef, as: ForgeIdentity = "bot"): Promise<GitCredentials> {
      const token = await tokens.token({ repo, identity: as });
      // GitHub accepts a token as the password with this fixed user name.
      return {
        username: "x-access-token",
        password: token.value,
        ...(token.expiresAt === undefined ? {} : { expiresAt: token.expiresAt }),
      };
    },

    // One token kind: the same token, marked for pushing. The write guard withholds it outside live.
    async pushCredentials(repo: RepoRef, as: ForgeIdentity = "bot"): Promise<PushCredentials> {
      return { ...(await this.gitCredentials(repo, as)), use: "push" };
    },

    async rateBudget(repo?: RepoRef): Promise<RateBudget[]> {
      const json = await api.json({
        method: "GET",
        path: "/rate_limit",
        ...(repo === undefined ? {} : { repo }),
      });
      const resources = at(json, "resources");
      if (!isRecord(resources)) return [];
      return Object.entries(resources)
        .filter((entry): entry is [string, Record<string, unknown>] => isRecord(entry[1]))
        .map(([bucket, value]) => ({
          bucket,
          remaining: reqInt(value, "remaining", "GitHub response"),
          limit: reqInt(value, "limit", "GitHub response"),
          resetAt: new Date(reqInt(value, "reset", "GitHub response") * 1000),
        }));
    },
  };
}

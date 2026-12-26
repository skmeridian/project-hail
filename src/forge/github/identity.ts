import type { Actor, ForgeIdentity, GitCredentials, Identity, PushCredentials } from "../types.js";
import type { AccessToken, RateBudget, RepoRef, TokenProvider } from "../types.js";
import { isHostError } from "../types.js";
import type { GitHubApi } from "./api.js";
import { at, isRecord, optInt, reqInt, reqRecord, reqString } from "./json.js";
import { canonicalLogin } from "./types.js";

/** Configuration of the GitHub {@link Identity}. */
export interface GitHubIdentityOptions {
  readonly api: GitHubApi;
  /** Source of the credentials handed to host-side `git` when no narrower source is given. */
  readonly tokens: TokenProvider;
  /**
   * A source whose bot tokens can only READ repository contents
   * (`GitHubAppTokens.forUse("git-fetch")`). When given, `gitCredentials`
   * uses it and marks the bot's credential `access: "read"`, which is what
   * lets a repository in shadow mode clone at all. Composition must pass a
   * provider that really is read-only: the mark is believed.
   */
  readonly fetchTokens?: TokenProvider;
  /** A source narrowed to pushing (`GitHubAppTokens.forUse("git-push")`). Defaults to `tokens`. */
  readonly pushTokens?: TokenProvider;
  /** Logins known to be the bot's own, in any spelling. `whoami` adds what it learns. */
  readonly selfLogins?: readonly string[];
}

/** GitHub accepts a token as the password with this fixed user name. */
function gitLogin(token: AccessToken): GitCredentials {
  return {
    username: "x-access-token",
    password: token.value,
    ...(token.expiresAt === undefined ? {} : { expiresAt: token.expiresAt }),
  };
}

const VIEWER_QUERY = `query { viewer { __typename login databaseId } }`;

/**
 * Builds the identity service.
 *
 * - `whoami` asks GitHub. A personal token answers without a repository; an
 *   App's token is always for one, so with an App `repo` must be given.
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
    async whoami(as: ForgeIdentity = "bot", repo?: RepoRef): Promise<Actor> {
      const data = await api.graphql(
        VIEWER_QUERY,
        {},
        { identity: as, ...(repo === undefined ? {} : { repo }) },
      );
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

    async account(id: string, repo: RepoRef): Promise<Actor | null> {
      // Every id of GitHub is a number; anything else must not become a path.
      if (!/^[0-9]+$/u.test(id)) return null;
      try {
        const found = await api.json({ method: "GET", path: `/user/${id}`, repo });
        const login = reqString(found, "login", "GitHub response");
        const isBot = reqString(found, "type", "GitHub response") === "Bot";
        return { login, id: String(reqInt(found, "id", "GitHub response")), isBot };
      } catch (err) {
        if (isHostError(err, "not_found")) return null;
        throw err;
      }
    },

    isSelf(login: string): boolean {
      return self.has(canonicalLogin(login));
    },

    isBotAccount(actor: Actor): boolean {
      return actor.isBot === true || actor.login.endsWith("[bot]");
    },

    async gitCredentials(repo: RepoRef, as: ForgeIdentity = "bot"): Promise<GitCredentials> {
      // Only the app's own token is narrowed; the operator's personal token is whatever it is.
      const readOnly = as === "bot" && options.fetchTokens !== undefined;
      const token = await (readOnly ? options.fetchTokens : tokens).token({ repo, identity: as });
      return { ...gitLogin(token), ...(readOnly ? { access: "read" as const } : {}) };
    },

    // The guard releases this only in live; on GitHub it is also a differently scoped token.
    async pushCredentials(repo: RepoRef, as: ForgeIdentity = "bot"): Promise<PushCredentials> {
      const token = await (options.pushTokens ?? tokens).token({ repo, identity: as });
      return { ...gitLogin(token), use: "push" };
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

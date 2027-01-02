import { createPrivateKey, sign } from "node:crypto";
import type { KeyObject } from "node:crypto";

import type { Clock, Logger } from "../../core/types.js";
import { FetchTransport } from "../transport.js";
import type { FetchFn } from "../transport.js";
import { HostError, isHostError } from "../types.js";
import type { AccessToken, ForgeIdentity, HttpResponse, HttpTransport } from "../types.js";
import type { RepoRef, TokenProvider } from "../types.js";

/**
 * GitHub credentials for the host: an app's JSON Web Token, installation
 * access tokens exchanged for it, and an optional operator token.
 *
 * Nothing here logs, returns in an error or otherwise exposes a token or key.
 * Agents never receive what this module produces.
 *
 * Checked against GitHub's documentation on 2026-12-24 (not against a live
 * app):
 * - JWT claims, RS256 and `Authorization: Bearer`:
 *   https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-json-web-token-jwt-for-a-github-app
 * - Installation lookup, token creation, one-hour lifetime, `repositories`
 *   in the body, `x-access-token` as the git user name:
 *   https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-as-a-github-app-installation
 * - Response fields `id`, `permissions`, `token` and `expires_at`:
 *   https://docs.github.com/en/rest/apps/apps
 */

/** The longest lifetime GitHub accepts for an app JWT, in seconds. */
export const MAX_JWT_LIFETIME_SECONDS = 600;
/** How far in the past `iat` is set, so a slightly fast local clock is tolerated. */
export const JWT_BACKDATE_SECONDS = 60;

const base64url = (data: string | Buffer): string => Buffer.from(data).toString("base64url");

/**
 * Parses a PEM private key (PKCS#1 or PKCS#8). The thrown error never
 * contains key material, so a bad key cannot leak through a log line.
 */
export function parseAppPrivateKey(pem: string): KeyObject {
  let key: KeyObject;
  try {
    key = createPrivateKey({ key: pem.replace(/\\n/gu, "\n"), format: "pem" });
  } catch {
    throw new Error("the app private key could not be parsed as a PEM private key");
  }
  if (key.asymmetricKeyType !== "rsa") {
    throw new Error("the app private key must be an RSA key");
  }
  return key;
}

/**
 * Builds the JWT a GitHub App authenticates with: RS256, `iss` the app's
 * client id (or app id), `iat` back-dated by {@link JWT_BACKDATE_SECONDS}
 * and `exp` at most {@link MAX_JWT_LIFETIME_SECONDS} ahead. A longer
 * lifetime is clamped, because GitHub rejects the token outright.
 */
export function createAppJwt(input: {
  issuer: string;
  privateKey: KeyObject;
  now: Date;
  lifetimeSeconds?: number;
}): { jwt: string; expiresAt: Date } {
  const nowSeconds = Math.floor(input.now.getTime() / 1000);
  const lifetime = Math.min(
    Math.max(1, Math.floor(input.lifetimeSeconds ?? 540)),
    MAX_JWT_LIFETIME_SECONDS,
  );
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = base64url(
    JSON.stringify({
      iat: nowSeconds - JWT_BACKDATE_SECONDS,
      exp: nowSeconds + lifetime,
      iss: input.issuer,
    }),
  );
  const signature = sign("RSA-SHA256", Buffer.from(`${header}.${payload}`), input.privateKey);
  return {
    jwt: `${header}.${payload}.${base64url(signature)}`,
    expiresAt: new Date((nowSeconds + lifetime) * 1000),
  };
}

/** Options for {@link AppJwtProvider}. */
export interface AppJwtProviderOptions {
  /** The app's client id (recommended by GitHub) or its numeric app id. */
  readonly issuer: string;
  /** PEM text or an already parsed key. */
  readonly privateKey: string | KeyObject;
  readonly clock: Clock;
  /** A cached JWT is replaced this long before it expires. */
  readonly marginSeconds?: number;
}

/**
 * A `TokenProvider` that authenticates as the app itself. It is used only for
 * the app-level endpoints (finding an installation, creating an installation
 * token); everything else uses an installation token.
 */
export class AppJwtProvider implements TokenProvider {
  private readonly key: KeyObject;
  private current: { jwt: string; expiresAt: Date } | null = null;

  constructor(private readonly options: AppJwtProviderOptions) {
    if (options.issuer.trim() === "") throw new Error("the app issuer (client id) is empty");
    this.key =
      typeof options.privateKey === "string"
        ? parseAppPrivateKey(options.privateKey)
        : options.privateKey;
  }

  token(): Promise<AccessToken> {
    const now = this.options.clock.now();
    const margin = (this.options.marginSeconds ?? 60) * 1000;
    if (this.current === null || this.current.expiresAt.getTime() - margin <= now.getTime()) {
      this.current = createAppJwt({ issuer: this.options.issuer, privateKey: this.key, now });
    }
    return Promise.resolve({
      value: this.current.jwt,
      scheme: "bearer",
      expiresAt: this.current.expiresAt,
    });
  }

  invalidate(): void {
    this.current = null;
  }
}

/** Splits `owner/name`. GitHub slugs have exactly two segments. */
export function splitGitHubSlug(slug: string): { owner: string; name: string } {
  const parts = slug.split("/");
  const [owner, name] = parts;
  if (parts.length !== 2 || owner === undefined || name === undefined || !owner || !name) {
    throw new HostError("validation", "a GitHub repository slug has the form owner/name");
  }
  return { owner, name };
}

/** What an installation token will be used for. Each use gets its own token with its own permissions. */
export type GitHubTokenUse =
  "read" | "post" | "write" | "checks" | "git-fetch" | "git-push" | "ci-rerun";

/** The `permissions` object of a token request: permission name to access level. */
export type GitHubTokenPermissions = Readonly<Record<string, "read" | "write">>;

/**
 * The least each use needs, requested explicitly so a token never carries
 * everything the app was granted:
 *
 * - `read`: reading pull requests, comments, reviews, files, checks and statuses.
 *   `actions` is what lets a check run made by GitHub Actions be traced to
 *   the workflow that produced it; without it such a run has no workflow
 *   source and can never satisfy a required check bound to one.
 * - `post`: comments and labels. It can neither push nor merge; GitHub would
 *   also let it review, edit and close a pull request, which Hail does not do
 *   with it. Apart from `write` for the same reason as `checks` below: an App
 *   that may not write contents can still post.
 * - `write`: the host's other API writes. Reviews and pull request edits
 *   (`pull_requests`), merging, updating and deleting a branch (`contents`).
 * - `checks`: publishing Hail's own check, and nothing else. Apart from
 *   `write`, because GitHub refuses the whole request for a token when the
 *   app lacks one of its permissions: an app without this one can do all else.
 * - `git-fetch`: cloning and fetching.
 * - `git-push`: pushing a branch. `workflows` is deliberately absent, so a
 *   pushed commit cannot change CI workflow files.
 * - `ci-rerun`: starting a workflow run again. `actions: write` also allows
 *   starting, stopping, approving, disabling and deleting runs and workflows,
 *   so it is asked for by this use alone, and an app needs it only where an
 *   operator turned re-runs on.
 *
 * GitHub refuses a request for a permission the app was not granted, so the
 * app must hold at least these; narrow or widen a use with the `permissions`
 * option.
 */
export const GITHUB_TOKEN_PERMISSIONS: Readonly<Record<GitHubTokenUse, GitHubTokenPermissions>> = {
  read: {
    metadata: "read",
    contents: "read",
    pull_requests: "read",
    issues: "read",
    checks: "read",
    statuses: "read",
    actions: "read",
  },
  post: { metadata: "read", issues: "write", pull_requests: "write" },
  write: {
    metadata: "read",
    contents: "write",
    pull_requests: "write",
    issues: "write",
    checks: "read",
    statuses: "read",
  },
  checks: { metadata: "read", checks: "write" },
  "git-fetch": { metadata: "read", contents: "read" },
  "git-push": { metadata: "read", contents: "write" },
  "ci-rerun": { metadata: "read", actions: "write" },
};

/** What an app without a permission cannot do, and what it needs, for the uses a small app may lack. */
const REFUSED: Readonly<Partial<Record<GitHubTokenUse, string>>> = {
  checks: "publish checks; the App needs the repository permission Checks: write",
  post: "post comments and labels; the App needs the repository permissions Issues: write and Pull requests: write",
};

/** Options for {@link GitHubAppTokens}. */
export interface GitHubAppTokensOptions {
  /** A transport that authenticates as the app (its token provider is an {@link AppJwtProvider}). */
  readonly app: HttpTransport;
  readonly clock: Clock;
  /** Diagnostic hook for the Date header on an existing App-authenticated request. */
  readonly onDateHeader?: (value: string | undefined) => void;
  /**
   * Supplies the operator's personal access token, read when needed (so a
   * rotated value is picked up) or undefined when none is configured.
   */
  readonly operatorToken?: () => string | undefined;
  /** The name of the setting that holds the operator token, for error messages. Never its value. */
  readonly operatorTokenSetting?: string;
  /** A cached installation token is replaced this long before it expires. Default 5 minutes. */
  readonly marginSeconds?: number;
  /**
   * `repository` (default): each token is limited to the one repository it
   * was asked for. `installation`: one token per installation, covering
   * every repository the installation was granted; fewer token requests,
   * wider reach if a token leaks.
   */
  readonly scope?: "repository" | "installation";
  /**
   * The use `token()` serves when no view was chosen with `forUse`. Default
   * `read`: a caller that never said what it needs gets a token that cannot
   * change anything. Code that writes asks for `forUse("write")` explicitly.
   */
  readonly defaultUse?: GitHubTokenUse;
  /** Replaces the permission set of a use, for an app that is granted less or needs more. */
  readonly permissions?: Partial<Record<GitHubTokenUse, GitHubTokenPermissions>>;
  readonly log?: Logger;
}

interface CachedToken {
  readonly token: AccessToken;
  readonly expiresAt: Date;
}

function field(json: unknown, name: string): unknown {
  return typeof json === "object" && json !== null
    ? (json as Record<string, unknown>)[name]
    : undefined;
}

/**
 * The GitHub `TokenProvider`.
 *
 * - `bot`: an installation access token. The installation is looked up per
 *   repository (`GET /repos/{owner}/{repo}/installation`) and a token is
 *   created for it (`POST /app/installations/{id}/access_tokens`). Tokens
 *   live one hour; they are cached and replaced before they expire, and
 *   concurrent callers share one creation request. Each token is limited to
 *   one repository and to the permissions of its use
 *   ({@link GITHUB_TOKEN_PERMISSIONS}).
 * - `operator`: the configured personal access token of a human account.
 *
 * A missing credential is an error naming the setting, never a silent
 * fallback from one identity to the other.
 */
export class GitHubAppTokens implements TokenProvider {
  private readonly installations = new Map<string, Promise<string>>();
  private readonly tokens = new Map<string, CachedToken>();
  private readonly pending = new Map<string, Promise<CachedToken>>();
  private readonly generations = new Map<string, number>();
  private app: Promise<number> | undefined;

  constructor(private readonly options: GitHubAppTokensOptions) {}

  /** Transport for endpoints authenticated by the App JWT itself. */
  appTransport(): HttpTransport {
    return this.options.app;
  }

  /**
   * The App's numeric id, asked of GitHub once: the configured issuer may be
   * a client id, and check runs name the App by its id.
   */
  appId(): Promise<number> {
    this.app ??= this.readAppId();
    return this.app;
  }

  private async readAppId(): Promise<number> {
    try {
      const { json } = await this.options.app.request({ method: "GET", path: "/app" });
      const id = field(json, "id");
      if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) {
        throw new HostError("validation", "GitHub did not name the App's id");
      }
      return id;
    } catch (error) {
      // A failed read is not remembered; the next call asks again.
      this.app = undefined;
      throw error;
    }
  }

  /**
   * A token for the configured default use: `read` unless set otherwise, so
   * the least privilege is what a caller gets without asking. Writes use
   * `forUse("write")`.
   */
  token(request: { repo?: RepoRef; identity?: ForgeIdentity }): Promise<AccessToken> {
    return this.tokenFor(this.options.defaultUse ?? "read", request);
  }

  /**
   * A view of this provider whose bot tokens carry only the permissions of
   * one use. Give a transport that only reads the `read` view and the git
   * credential helper the `git-fetch` or `git-push` view, so a token that
   * leaks from one place cannot do another place's work.
   */
  forUse(use: GitHubTokenUse): TokenProvider {
    return {
      token: (request) => this.tokenFor(use, request),
      invalidate: (request) => {
        this.invalidate(request);
      },
    };
  }

  /**
   * Drops everything known about the repository's credentials. A token that
   * is being created at this moment was asked for before the rejection, so
   * its result is discarded too, never cached or handed out: the app may
   * have been reinstalled, and the old installation's token is then dead.
   */
  invalidate(request: { repo?: RepoRef; identity?: ForgeIdentity }): void {
    if (request.identity === "operator" || request.repo === undefined) return;
    const slug = request.repo.slug.toLowerCase();
    this.generations.set(slug, this.generation(slug) + 1);
    for (const use of Object.keys(GITHUB_TOKEN_PERMISSIONS)) {
      this.tokens.delete(`${slug}\n${use}`);
      this.pending.delete(`${slug}\n${use}`);
    }
    this.installations.delete(slug);
  }

  /**
   * Whether the installation grants the app to write contents in `repo`. The
   * token's own permissions cannot tell: a token for reading asks for less than
   * was granted. Read anew every time, because an owner can change it.
   */
  async mayWriteContents(repo: RepoRef): Promise<boolean> {
    const { json } = await this.lookUp(repo);
    return field(field(json, "permissions"), "contents") === "write";
  }

  /**
   * What the App's installation for `repo` was granted: permission name to
   * access level. Null when GitHub's answer does not say. It creates no token.
   */
  async grantedPermissions(repo: RepoRef): Promise<ReadonlyMap<string, string> | null> {
    const { json } = await this.lookUp(repo);
    const granted = field(json, "permissions");
    if (typeof granted !== "object" || granted === null || Array.isArray(granted)) return null;
    return new Map(
      Object.entries(granted).filter((entry): entry is [string, string] => {
        return typeof entry[1] === "string";
      }),
    );
  }

  private lookUp(repo: RepoRef): Promise<HttpResponse> {
    const { owner, name } = splitGitHubSlug(repo.slug);
    return this.options.app.request({
      method: "GET",
      path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/installation`,
    });
  }

  private generation(slug: string): number {
    return this.generations.get(slug) ?? 0;
  }

  private async tokenFor(
    use: GitHubTokenUse,
    request: { repo?: RepoRef; identity?: ForgeIdentity },
  ): Promise<AccessToken> {
    if (request.identity === "operator") return this.operator();
    const repo = request.repo;
    if (repo === undefined) {
      throw new HostError("validation", "an installation token is always for a repository");
    }
    const slug = repo.slug.toLowerCase();
    const key = `${slug}\n${use}`;
    const margin = (this.options.marginSeconds ?? 300) * 1000;
    const fresh = (entry: CachedToken): boolean =>
      entry.expiresAt.getTime() - margin > this.options.clock.now().getTime();
    const cached = this.tokens.get(key);
    if (cached !== undefined) {
      if (fresh(cached)) return cached.token;
      this.tokens.delete(key);
    }
    for (let round = 0; round < 3; round += 1) {
      const generation = this.generation(slug);
      let pending = this.pending.get(key);
      if (pending === undefined) {
        const mine = this.create(repo, use);
        const forget = (): void => {
          if (this.pending.get(key) === mine) this.pending.delete(key);
        };
        mine.then(forget, forget);
        this.pending.set(key, mine);
        pending = mine;
      }
      const created = await pending;
      // Invalidated while it was being created: the result is unusable. Ask again.
      if (this.generation(slug) !== generation) continue;
      // Not cached when the forge issued something already inside the margin.
      if (fresh(created)) this.tokens.set(key, created);
      return created.token;
    }
    throw new HostError(
      "transient",
      "the installation token was invalidated repeatedly while it was being created",
    );
  }

  private operator(): AccessToken {
    const value = this.options.operatorToken?.();
    if (value === undefined || value.trim() === "") {
      const setting = this.options.operatorTokenSetting ?? "the operator token";
      throw new HostError("forbidden", `no operator credential is configured (${setting})`);
    }
    return { value: value.trim(), scheme: "bearer" };
  }

  private installationId(repo: RepoRef): Promise<string> {
    const key = repo.slug.toLowerCase();
    let lookup = this.installations.get(key);
    if (lookup === undefined) {
      lookup = this.lookUp(repo).then((response) => {
        const id = field(response.json, "id");
        if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) {
          throw new HostError("validation", "the installation lookup returned no installation id");
        }
        return String(id);
      });
      this.installations.set(key, lookup);
      lookup.catch(() => {
        // A failed lookup is not remembered; the next call asks again.
        if (this.installations.get(key) === lookup) this.installations.delete(key);
      });
    }
    return lookup;
  }

  private async create(repo: RepoRef, use: GitHubTokenUse): Promise<CachedToken> {
    const installation = await this.installationId(repo);
    const { name } = splitGitHubSlug(repo.slug);
    const asked = this.options.app.request({
      method: "POST",
      path: `/app/installations/${installation}/access_tokens`,
      body: {
        ...(this.options.scope === "installation" ? {} : { repositories: [name] }),
        permissions: this.options.permissions?.[use] ?? GITHUB_TOKEN_PERMISSIONS[use],
      },
    });
    const response = await asked.catch((error: unknown) => {
      // GitHub's answer to a permission the app does not hold.
      const lacking = REFUSED[use];
      if (lacking !== undefined && isHostError(error, "validation")) {
        throw new HostError("forbidden", `GitHub gave no token that may ${lacking}`, error.status);
      }
      throw error;
    });
    const value = field(response.json, "token");
    const expires = field(response.json, "expires_at");
    const expiresAt = new Date(typeof expires === "string" ? expires : Number.NaN);
    if (typeof value !== "string" || value === "" || Number.isNaN(expiresAt.getTime())) {
      throw new HostError(
        "validation",
        "the installation token response is not in the documented shape",
      );
    }
    this.options.log?.event("forge.auth.token-created", {
      repo: repo.slug,
      use,
      installation,
      expiresAt,
    });
    return { token: { value, scheme: "bearer", expiresAt }, expiresAt };
  }
}

/**
 * A `TokenProvider` for an installation that uses personal access tokens
 * instead of an app: one token for the bot identity and, optionally, another
 * for the operator. Each is read when needed and never cached here.
 */
export class GitHubPatTokens implements TokenProvider {
  constructor(
    private readonly options: {
      botToken: () => string | undefined;
      botTokenSetting?: string;
      operatorToken?: () => string | undefined;
      operatorTokenSetting?: string;
    },
  ) {}

  token(request: { repo?: RepoRef; identity?: ForgeIdentity }): Promise<AccessToken> {
    const operator = request.identity === "operator";
    const value = operator ? this.options.operatorToken?.() : this.options.botToken();
    if (value === undefined || value.trim() === "") {
      const setting = operator
        ? (this.options.operatorTokenSetting ?? "the operator token")
        : (this.options.botTokenSetting ?? "the bot token");
      const who = operator ? "operator" : "bot";
      return Promise.reject(
        new HostError("forbidden", `no ${who} credential is configured (${setting})`),
      );
    }
    return Promise.resolve({ value: value.trim(), scheme: "bearer" });
  }

  invalidate(): void {
    // Nothing is cached; the next call reads the setting again.
  }
}

/** The REST API version these calls were checked against. */
export const GITHUB_API_VERSION = "2026-03-10";
/** The public GitHub API. A GitHub Enterprise Server instance uses `https://<host>/api/v3`. */
export const GITHUB_API_BASE_URL = "https://api.github.com";

/** The headers GitHub asks every REST request to carry. */
export function githubApiHeaders(userAgent = "hail"): Record<string, string> {
  return {
    accept: "application/vnd.github+json",
    "x-github-api-version": GITHUB_API_VERSION,
    "user-agent": userAgent,
  };
}

/**
 * Wires app authentication from its parts: a transport that signs each
 * request with the app's JWT, and the installation token provider on top.
 * The JWT transport is private to this function, so the app's own identity
 * cannot be used for anything but obtaining installation tokens.
 */
export function createGitHubAppTokens(
  options: Omit<GitHubAppTokensOptions, "app"> & {
    readonly fetch: FetchFn;
    readonly issuer: string;
    readonly privateKey: string | KeyObject;
    readonly apiBaseUrl?: string;
    readonly userAgent?: string;
  },
): GitHubAppTokens {
  const { fetch, issuer, privateKey, apiBaseUrl, userAgent, onDateHeader, ...rest } = options;
  const app = new FetchTransport({
    baseUrl: apiBaseUrl ?? GITHUB_API_BASE_URL,
    fetch,
    clock: rest.clock,
    tokens: new AppJwtProvider({ issuer, privateKey, clock: rest.clock }),
    defaultHeaders: githubApiHeaders(userAgent),
    signsIn: true,
    ...(onDateHeader === undefined ? {} : { onDateHeader }),
  });
  return new GitHubAppTokens({ ...rest, app });
}

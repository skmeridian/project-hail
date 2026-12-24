import { isValidForgeId, isValidRepoSlug } from "../../util/threadKey.js";
import { HostError } from "../types.js";
import type { HttpTransport, RepoRef, TokenProvider } from "../types.js";

/**
 * Which product the instance runs. Gitea and Forgejo share one API lineage but
 * their published references differ in a few field names and features; the
 * adapter sends what the selected product documents.
 */
export type GiteaFlavor = "gitea" | "forgejo";

/** What composition code passes to build a Gitea or Forgejo adapter. */
export interface GiteaOptions {
  /** The configuration key of this instance (`forges.<forgeId>`). */
  readonly forgeId: string;
  /** The installation's default forge id; decides whether keys carry an `@forgeId` suffix. */
  readonly defaultForgeId: string;
  /** Web root of the instance, with any sub-path (`https://forge.example/git`). Always self-hosted, so always required. */
  readonly baseUrl: string;
  readonly flavor: GiteaFlavor;
  /** The shared HTTP boundary. It adds credentials; the adapter never sees a token on a request. */
  readonly transport: HttpTransport;
  /** Source of the access token, used only for host-side `git` credentials. */
  readonly tokens: TokenProvider;
  /** Login of the bot account, as configured. */
  readonly botLogin: string;
  /** Webhook secrets; more than one only while a secret is being rotated. */
  readonly webhookSecrets: readonly string[];
  /** Items asked for per page. The instance may cap it lower. Default 50. */
  readonly pageSize?: number;
  /** Pages read before a list is declared truncated. Default 40. */
  readonly maxPages?: number;
}

/** The resolved settings every call in the adapter shares. */
export interface GiteaContext {
  readonly forgeId: string;
  readonly defaultForgeId: string;
  /** Normalised web root without a trailing slash. */
  readonly instance: string;
  readonly flavor: GiteaFlavor;
  readonly transport: HttpTransport;
  readonly tokens: TokenProvider;
  readonly botLogin: string;
  readonly pageSize: number;
  readonly maxPages: number;
}

/** Path prefix of the REST API below the instance root. */
export const API_PREFIX = "/api/v1";

/**
 * Validates and normalises the options. A bad base URL or forge id is refused
 * here, at start-up, so no request is ever sent to a half-configured instance.
 *
 * @throws {TypeError} when an option is malformed.
 */
export function createGiteaContext(options: GiteaOptions): GiteaContext {
  if (!isValidForgeId(options.forgeId) || !isValidForgeId(options.defaultForgeId)) {
    throw new TypeError("invalid forge id for a Gitea or Forgejo instance");
  }
  const pageSize = options.pageSize ?? 50;
  const maxPages = options.maxPages ?? 40;
  if (!Number.isSafeInteger(pageSize) || pageSize < 1) throw new TypeError("invalid pageSize");
  if (!Number.isSafeInteger(maxPages) || maxPages < 1) throw new TypeError("invalid maxPages");
  if (options.botLogin.trim() === "") throw new TypeError("botLogin must not be empty");
  return {
    forgeId: options.forgeId,
    defaultForgeId: options.defaultForgeId,
    instance: normaliseBaseUrl(options.baseUrl),
    flavor: options.flavor,
    transport: options.transport,
    tokens: options.tokens,
    botLogin: options.botLogin,
    pageSize,
    maxPages,
  };
}

/**
 * Normalises a configured `base_url`: http or https only, no credentials, no
 * query or fragment, no trailing slash. Credentials in a URL would end up in
 * logs and clone URLs, so they are refused rather than stripped silently.
 *
 * @throws {TypeError} when the URL is not acceptable.
 */
export function normaliseBaseUrl(baseUrl: string): string {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new TypeError("base_url is not an absolute URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new TypeError("base_url must use http or https");
  }
  if (url.username !== "" || url.password !== "") {
    throw new TypeError("base_url must not contain credentials");
  }
  if (url.search !== "" || url.hash !== "") {
    throw new TypeError("base_url must not contain a query or fragment");
  }
  return `${url.origin}${url.pathname.replace(/\/+$/u, "")}`;
}

/**
 * Splits a slug into owner and name. Gitea and Forgejo repositories are always
 * exactly `owner/name`; anything else is refused before it reaches a URL.
 *
 * @throws {HostError} `validation` for any other shape.
 */
export function splitSlug(slug: string): { owner: string; name: string } {
  const parts = slug.split("/");
  const owner = parts[0];
  const name = parts[1];
  if (!isValidRepoSlug(slug) || parts.length !== 2 || owner === undefined || name === undefined) {
    throw new HostError("validation", "a Gitea or Forgejo repository slug must be owner/name");
  }
  return { owner, name };
}

/**
 * Builds the API path of a repository resource. Owner and name are
 * percent-encoded, so untrusted text can never add a path segment or a query.
 * `suffix` is written by the adapter and starts with `/` or is empty.
 */
export function repoPath(repo: RepoRef, suffix = ""): string {
  const { owner, name } = splitSlug(repo.slug);
  return `${API_PREFIX}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}${suffix}`;
}

/**
 * Encodes a branch or ref name for a path, keeping `/` between segments: the
 * documented routes take the ref as the rest of the path.
 */
export function encodeRef(ref: string): string {
  return ref.split("/").map(encodeURIComponent).join("/");
}

/** Appends a query string built from defined values only. */
export function withQuery(
  path: string,
  query: Readonly<Record<string, string | number | undefined>>,
): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) params.set(key, String(value));
  }
  const text = params.toString();
  return text === "" ? path : `${path}?${text}`;
}

/** Guards that a repository reference belongs to this instance; a mix-up would send a write to the wrong forge. */
export function assertOwnRepo(context: GiteaContext, repo: RepoRef): void {
  if (repo.forgeId !== context.forgeId) {
    throw new HostError("validation", `repository belongs to forge "${repo.forgeId}"`);
  }
}

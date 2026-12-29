import { isValidForgeId, isValidRepoSlug } from "../../util/threadKey.js";
import { HostError } from "../types.js";
import type { ForgeCapabilities, PrRef, RepoRef } from "../types.js";
import { isCommitId } from "../../util/commitId.js";

/** The REST base of Bitbucket Cloud. */
export const BITBUCKET_API_BASE = "https://api.bitbucket.org/2.0";

/** The web and git base of Bitbucket Cloud. */
export const BITBUCKET_WEB_BASE = "https://bitbucket.org";

/** How one Bitbucket Cloud instance is configured. Secrets arrive as values; composition code reads them from the environment. */
export interface BitbucketOptions {
  /** The configuration key of this forge instance. */
  readonly forgeId: string;
  /** The installation's default forge; decides whether thread keys and delivery ids carry a forge suffix or prefix. */
  readonly defaultForgeId: string;
  /** REST base without a trailing slash. Defaults to {@link BITBUCKET_API_BASE}. */
  readonly apiBase?: string;
  /** Web and git base without a trailing slash. Defaults to {@link BITBUCKET_WEB_BASE}. */
  readonly webBase?: string;
  /** The webhook secret. Without one every webhook is rejected and only polling ingest works. */
  readonly webhookSecret?: string;
  /**
   * The bot account's UUID as Bitbucket spells it (`{…}`). Needed with a
   * repository, project or workspace access token, which cannot read the
   * current-user endpoint.
   */
  readonly botUuid?: string;
  /** Upper bound on pages followed for one list. Past it the list is `truncated`, never partial. Defaults to 50. */
  readonly maxPages?: number;
}

/** {@link BitbucketOptions} with defaults applied and validated. */
export interface ResolvedBitbucketOptions {
  readonly forgeId: string;
  readonly defaultForgeId: string;
  readonly apiBase: string;
  readonly webBase: string;
  readonly webhookSecret: string | null;
  readonly botUuid: string | null;
  readonly maxPages: number;
}

/**
 * What Bitbucket Cloud offers, as read from its REST and webhook documentation.
 * Pull requests have no labels, so `label` consent is unavailable and the
 * default consent is `reviewer`. The merge call takes no expected head, so the
 * head guard is emulated. Approvals do not name a commit.
 */
export const BITBUCKET_CAPABILITIES: ForgeCapabilities = Object.freeze({
  labels: false,
  hiddenMarkers: false,
  threadResolve: true,
  drafts: "native",
  mergeHeadGuard: "emulated",
  mergeQueue: false,
  checks: true,
  requiredChecks: false,
  approvals: "unbound",
  webhookAuth: "hmac-sha256",
  editHistory: false,
  reviewerRequest: true,
  branchSync: false,
  issueSource: false,
  issueParts: false,
});

/**
 * Applies defaults and refuses a configuration that could send credentials to
 * a non-HTTPS endpoint or build an ambiguous key.
 */
export function resolveBitbucketOptions(options: BitbucketOptions): ResolvedBitbucketOptions {
  if (!isValidForgeId(options.forgeId) || !isValidForgeId(options.defaultForgeId)) {
    throw new HostError("validation", "bitbucket: forgeId and defaultForgeId must be forge ids");
  }
  const apiBase = stripSlash(options.apiBase ?? BITBUCKET_API_BASE);
  const webBase = stripSlash(options.webBase ?? BITBUCKET_WEB_BASE);
  for (const [name, value] of [
    ["apiBase", apiBase],
    ["webBase", webBase],
  ] as const) {
    if (!/^https:\/\/[^\s/?#@]+(\/[^\s?#]*)?$/u.test(value)) {
      throw new HostError("validation", `bitbucket: ${name} must be an https URL without query`);
    }
  }
  const maxPages = options.maxPages ?? 50;
  if (!Number.isInteger(maxPages) || maxPages < 1) {
    throw new HostError("validation", "bitbucket: maxPages must be a positive integer");
  }
  const secret = options.webhookSecret;
  return {
    forgeId: options.forgeId,
    defaultForgeId: options.defaultForgeId,
    apiBase,
    webBase,
    webhookSecret: secret === undefined || secret === "" ? null : secret,
    botUuid: options.botUuid === undefined ? null : options.botUuid,
    maxPages,
  };
}

function stripSlash(url: string): string {
  return url.replace(/\/+$/u, "");
}

/** A `workspace/repo` slug split into its two parts. */
export interface BitbucketSlug {
  readonly workspace: string;
  readonly repo: string;
}

/**
 * Splits a Bitbucket slug. Exactly two segments: a slug with more could
 * address another repository's API path.
 */
export function parseBitbucketSlug(slug: string): BitbucketSlug {
  const parts = slug.split("/");
  const [workspace, repo] = parts;
  if (
    !isValidRepoSlug(slug) ||
    parts.length !== 2 ||
    workspace === undefined ||
    repo === undefined
  ) {
    throw new HostError("validation", "bitbucket: a repository slug is `workspace/repo`");
  }
  return { workspace, repo };
}

/** API path of a repository. Refuses a reference that belongs to another forge instance. */
export function repoPath(options: ResolvedBitbucketOptions, repo: RepoRef): string {
  if (repo.forgeId !== options.forgeId) {
    throw new HostError("validation", "bitbucket: the repository belongs to another forge");
  }
  const { workspace, repo: name } = parseBitbucketSlug(repo.slug);
  return `/repositories/${encodeURIComponent(workspace)}/${encodeURIComponent(name)}`;
}

/** API path of a pull request. The number must be a positive integer so it cannot smuggle a path. */
export function prPath(options: ResolvedBitbucketOptions, pr: PrRef): string {
  if (!Number.isSafeInteger(pr.number) || pr.number < 1) {
    throw new HostError("validation", "bitbucket: a pull request number is a positive integer");
  }
  return `${repoPath(options, pr.repo)}/pullrequests/${String(pr.number)}`;
}

/** Encodes a branch name for a path, keeping `/` between segments as Bitbucket's own links do. */
export function encodeBranch(branch: string): string {
  return branch.split("/").map(encodeURIComponent).join("/");
}

/** Encodes a numeric id (comment, task) for a path, refusing anything that is not digits. */
export function numericId(id: string, what: string): string {
  if (!/^[0-9]{1,18}$/u.test(id)) {
    throw new HostError("validation", `bitbucket: ${what} id is not numeric`);
  }
  return id;
}

/** A commit id as Bitbucket accepts it in a path: a full one, or its first 7 digits or more. */
export function commitId(sha: string): string {
  const lower = sha.toLowerCase();
  if (!isCommitId(lower)) {
    throw new HostError("validation", "bitbucket: a commit id is 7 to 64 hex digits");
  }
  return lower;
}

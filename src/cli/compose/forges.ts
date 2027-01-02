import { randomUUID } from "node:crypto";
import type { KeyObject } from "node:crypto";

import { configFor, routeRepo } from "../../config/resolve.js";
import type { ForgeConfig, HailConfig, RepoConfig } from "../../config/types.js";
import type { Clock, Logger } from "../../core/types.js";
import {
  GITHUB_TOKEN_PERMISSIONS,
  GitHubPatTokens,
  createGitHubAppTokens,
  githubApiHeaders,
  parseAppPrivateKey,
} from "../../forge/github/auth.js";
import {
  DEFAULT_API_URL,
  createGitHubCodeHost,
  isClassicToken,
  readTokenReach,
  repoPath,
} from "../../forge/github/index.js";
import { seesMergeSettings } from "../../forge/github/readTokenReach.js";
import { createWritePacer } from "../../forge/github/pacing.js";
import { MemoryEtagCache } from "../../forge/etagCache.js";
import type { EtagCache } from "../../forge/etagCache.js";
import { DEFAULT_BUCKET } from "../../forge/rateBudget.js";
import type { RateBudgetTracker } from "../../forge/rateBudget.js";
import { SharedPauses } from "../../forge/sharedPauses.js";
import { FetchTransport } from "../../forge/transport.js";
import type { FetchFn } from "../../forge/transport.js";
import { HostError } from "../../forge/types.js";
import type {
  CodeHost,
  ForgeRegistry,
  HttpRequest,
  HttpTransport,
  RepoRef,
  TokenProvider,
} from "../../forge/types.js";
import { guardWrites } from "../../forge/writeGuard.js";
import type { WriteMode } from "../../forge/writeGuard.js";
import { parseDuration } from "../../util/duration.js";
import { ComposeError } from "./runtime.js";
import { readSetting } from "./secrets.js";
import type { ComposedSecrets } from "./secrets.js";

/** What {@link composeForges} needs. */
export interface ForgeDeps {
  readonly secrets: Pick<ComposedSecrets, "read">;
  readonly fetch: FetchFn;
  readonly clock: Clock;
  readonly log: Logger;
  /** What other processes were refused. Omitted: this process is alone. */
  readonly pauses?: SharedPauses;
  readonly onDateHeader?: (value: string | undefined) => void;
}

/** The settings of a repository, or undefined when it is not listed for the forge it lives on. */
export function listedRepo(config: HailConfig, repo: RepoRef): RepoConfig | undefined {
  const found = configFor(config, repo.slug);
  return found === undefined || found.forge !== repo.forgeId ? undefined : found;
}

/**
 * The write mode of a repository, read from configuration at the moment of
 * the write: `live` and `shadow` as routed, and `off` for a repository that
 * is not listed, not routed to this instance or switched off.
 *
 * Invariant: there is no path to `live` except a listed, owned repository
 * whose mode is `live`. Slugs match without regard to letter case.
 */
export function writeModeFor(config: HailConfig): (repo: RepoRef) => WriteMode {
  return (repo) => {
    if (listedRepo(config, repo) === undefined) return "off";
    const route = routeRepo(config, repo.slug);
    return route === "drop" ? "off" : route;
  };
}

/** The forge ids that at least one repository this instance serves lives on. */
export function forgesInUse(config: HailConfig): string[] {
  const used = new Set<string>();
  for (const repo of Object.values(config.repos)) {
    if (routeRepo(config, repo.slug) !== "drop") used.add(repo.forge);
  }
  return [...used];
}

/** One credential source per use, each as narrow as the forge lets it be. */
interface GitHubTokenSet {
  readonly read: TokenProvider;
  readonly write: TokenProvider;
  /** For comments and labels: it can neither push nor merge. Present only for an App, whose tokens can be narrowed. */
  readonly post?: TokenProvider;
  /**
   * For `git fetch`. Present only when the credential cannot write, which is
   * what lets a shadowed repository be cloned; the write guard withholds any
   * other. For an App that is how the token is minted; a `read_token` is
   * read-only because the operator made it so.
   */
  readonly fetch?: TokenProvider;
  readonly push: TokenProvider;
  readonly appTransport?: HttpTransport;
  /** For Hail's own check. Present only for an App: nobody else can create a check run. */
  readonly checks?: { readonly tokens: TokenProvider; readonly appId: () => Promise<number> };
  /** For starting a failed CI run again. Present only where the operator allowed it. */
  readonly rerun?: TokenProvider;
  /** For an App: whether its installation grants to write contents. A personal token is asked about by the adapter. */
  readonly mayWriteContents?: (repo: RepoRef) => Promise<boolean>;
  /** For an App: what its installation was granted, or null when GitHub did not say. */
  readonly grantedPermissions?: (repo: RepoRef) => Promise<ReadonlyMap<string, string> | null>;
}

/**
 * Bounds of the conditional-request cache of one forge: at most 64 million
 * characters. A page of 100 pull requests is about 2 million. An unchanged
 * answer usually costs nothing of the hourly limit; a lost entry costs one
 * request.
 */
const READ_CACHE = { maxEntries: 16, maxEntryBytes: 4_000_000 };

/** The key of an App, parsed here so that a wrong file is refused with the name of its setting. */
function appKey(setting: string, pem: string): KeyObject {
  try {
    return parseAppPrivateKey(pem);
  } catch (error) {
    // Its errors are written to be printed and hold nothing of the key.
    throw new ComposeError(`${setting}: ${error instanceof Error ? error.message : "not a key"}`);
  }
}

async function githubTokens(
  forgeId: string,
  forge: ForgeConfig,
  apiUrl: string,
  deps: ForgeDeps,
): Promise<GitHubTokenSet> {
  const { auth } = forge;
  const at = `forges.${forgeId}`;
  const read = (setting: string, value: string | number): Promise<string> =>
    readSetting(deps.secrets, `${at}.${setting}`, value);
  const operator =
    forge.operator_token === undefined
      ? undefined
      : await read("operator_token", forge.operator_token);
  const operatorToken = operator === undefined ? {} : { operatorToken: () => operator };
  if (auth.type === "app") {
    const issuer = await read("auth.app_id", auth.app_id);
    const tokens = createGitHubAppTokens({
      fetch: deps.fetch,
      issuer,
      privateKey: appKey(
        `${at}.auth.private_key`,
        await read("auth.private_key", auth.private_key),
      ),
      clock: deps.clock,
      apiBaseUrl: apiUrl,
      log: deps.log,
      ...(deps.onDateHeader === undefined ? {} : { onDateHeader: deps.onDateHeader }),
      operatorTokenSetting: `forges.${forgeId}.operator_token`,
      ...operatorToken,
    });
    return {
      read: tokens.forUse("read"),
      write: tokens.forUse("write"),
      post: tokens.forUse("post"),
      fetch: tokens.forUse("git-fetch"),
      push: tokens.forUse("git-push"),
      checks: { tokens: tokens.forUse("checks"), appId: () => tokens.appId() },
      appTransport: tokens.appTransport(),
      ...(forge.allow_ci_reruns ? { rerun: tokens.forUse("ci-rerun") } : {}),
      mayWriteContents: (repo) => tokens.mayWriteContents(repo),
      grantedPermissions: (repo) => tokens.grantedPermissions(repo),
    };
  }
  if (auth.type === "token") {
    const bot = await read("auth.token", auth.token);
    const tokens = new GitHubPatTokens({
      botToken: () => bot,
      botTokenSetting: `forges.${forgeId}.auth.token`,
      operatorTokenSetting: `forges.${forgeId}.operator_token`,
      ...operatorToken,
    });
    const rerun = forge.allow_ci_reruns ? { rerun: tokens } : {};
    if (auth.read_token === undefined) {
      return { read: tokens, write: tokens, push: tokens, ...rerun };
    }
    // A separate read-only token: reads and clones never carry the credential that can write.
    const readOnly = await read("auth.read_token", auth.read_token);
    const reader = new GitHubPatTokens({
      botToken: () => readOnly,
      botTokenSetting: `forges.${forgeId}.auth.read_token`,
      operatorTokenSetting: `forges.${forgeId}.operator_token`,
      ...operatorToken,
    });
    return { read: reader, write: tokens, fetch: reader, push: tokens, ...rerun };
  }
  throw new ComposeError(`forges.${forgeId}.auth.type must be app or token for a GitHub forge`);
}

/**
 * Finds the tracker of the request budget a request draws from: one per
 * account, whatever token and forge id it is used with, and for an App one
 * per installation, which is one per owner of repositories.
 */
export function requestBudgets(
  pauses: Pick<SharedPauses, "tracker">,
  apiUrl: string,
  { auth, bot_id: bot }: Pick<ForgeConfig, "auth" | "bot_id">,
): (request: HttpRequest) => RateBudgetTracker {
  return ({ identity, repo }) => {
    const owner = (repo?.slug.split("/")[0] ?? "").toLowerCase();
    const own = auth.type === "app" ? `installation:${bot}:${owner}` : `account:${bot}`;
    return pauses.tracker(addressOf(apiUrl), identity === "operator" ? "account:operator" : own);
  };
}

/** The address that names a forge in the shared pauses. */
function addressOf(apiUrl: string): string {
  return apiUrl.replace(/\/+$/u, "");
}

/** GitHub counts GraphQL apart from REST; it names the two buckets like this. */
const githubBucket = ({ url, path }: HttpRequest): string =>
  /\/graphql$/u.test(url ?? path ?? "") ? "graphql" : DEFAULT_BUCKET;

async function githubHost(
  forgeId: string,
  forge: ForgeConfig,
  defaultForgeId: string,
  deps: ForgeDeps,
  pauses: SharedPauses,
): Promise<CodeHost> {
  const { secret } = forge.webhook;
  if (secret === undefined && forge.webhook.enabled) {
    throw new ComposeError(`forges.${forgeId}.webhook.secret is required for a GitHub forge`);
  }
  const apiUrl = forge.base_url ?? DEFAULT_API_URL;
  const tokens = await githubTokens(forgeId, forge, apiUrl, deps);
  const budgetFor = requestBudgets(pauses, apiUrl, forge);
  const transport = (provider: TokenProvider, etagCache?: EtagCache): FetchTransport =>
    new FetchTransport({
      baseUrl: apiUrl,
      fetch: deps.fetch,
      clock: deps.clock,
      tokens: provider,
      defaultHeaders: githubApiHeaders(),
      budgetFor,
      bucketOf: githubBucket,
      // The transport with the cache carries the reads, GraphQL queries among them.
      ...(etagCache === undefined ? {} : { etagCache, effectOf: () => "read" as const }),
    });
  const selfHosted =
    forge.base_url === undefined
      ? {}
      : {
          apiUrl,
          graphqlUrl: `${apiUrl.replace(/\/+$/u, "").replace(/\/v3$/u, "")}/graphql`,
          webUrl: new URL(apiUrl).origin,
        };
  return createGitHubCodeHost({
    forgeId,
    defaultForgeId,
    transport: transport(tokens.write),
    ...(tokens.post === undefined ? {} : { postTransport: transport(tokens.post) }),
    // A cache key names the identity but not the token, so a cache belongs to one transport of one
    // forge: what one credential read is never served to another.
    readTransport: transport(tokens.read, new MemoryEtagCache(READ_CACHE)),
    tokens: tokens.read,
    ...(tokens.fetch === undefined ? {} : { fetchTokens: tokens.fetch }),
    pushTokens: tokens.push,
    ...(tokens.checks === undefined
      ? {}
      : {
          ownChecks: {
            transport: transport(tokens.checks.tokens),
            appId: tokens.checks.appId,
          },
        }),
    ...(tokens.appTransport === undefined ? {} : { appTransport: tokens.appTransport }),
    ...(tokens.rerun === undefined ? {} : { ciRerunTransport: transport(tokens.rerun) }),
    ...(tokens.mayWriteContents === undefined ? {} : { mayWriteContents: tokens.mayWriteContents }),
    // A forge that is only polled takes no deliveries: nobody knows this secret, so none can verify.
    webhookSecrets: [
      secret === undefined
        ? randomUUID()
        : await readSetting(deps.secrets, `forges.${forgeId}.webhook.secret`, secret),
    ],
    selfLogins: forge.bot_login === undefined ? [] : [forge.bot_login],
    botAccount: forge.auth.type === "app" ? "app" : "user",
    clock: deps.clock,
    pacer: createWritePacer({
      clock: deps.clock,
      minIntervalMs: parseDuration(forge.pacing.write_spacing),
      lastPauseEnd: () => pauses.lastWritePauseEnd(addressOf(apiUrl)),
    }),
    ...selfHosted,
  });
}

/**
 * Builds the code host of every forge a served repository lives on and
 * returns them behind the write guard.
 *
 * Invariants:
 * - Only the guarded host leaves this function. The unguarded one is not
 *   returned, stored or logged, so no caller can write around shadow mode or
 *   around a repository that is off.
 * - The mode is decided per write by `modeOf`; without it, from `config` ({@link writeModeFor}).
 * - API reads travel with a read-only credential; only the write transport
 *   holds one that can change anything. One read goes out with that one: the
 *   question whether it may push to a protected branch, which is about itself.
 * - A forge whose kind has no composed adapter is an error when a served
 *   repository needs it, never a silent skip.
 * - One of `wanted`, which no served repository needs, is left out when it
 *   cannot be built. The caller sees that in `ids()`.
 *
 * @throws {ComposeError} for a forge kind that is not composed yet or a missing setting.
 */
export async function composeForges(
  config: HailConfig,
  deps: ForgeDeps,
  modeOf: (repo: RepoRef) => WriteMode = writeModeFor(config),
  wanted: readonly string[] = [],
): Promise<ForgeRegistry> {
  const hosts = new Map<string, CodeHost>();
  const pauses = deps.pauses ?? new SharedPauses(deps);
  const build = async (forgeId: string): Promise<void> => {
    const forge = config.forges[forgeId];
    if (forge === undefined) throw new ComposeError(`forge ${forgeId} is not configured`);
    if (forge.kind !== "github") {
      throw new ComposeError(
        `forges.${forgeId}: kind ${forge.kind} is not wired into the command line yet; only github is`,
      );
    }
    const host = await githubHost(forgeId, forge, config.default_forge, deps, pauses);
    hosts.set(forgeId, guardWrites(host, modeOf, { log: deps.log, clock: deps.clock }));
  };
  for (const forgeId of forgesInUse(config)) await build(forgeId);
  for (const forgeId of new Set(wanted)) {
    if (!hosts.has(forgeId)) await build(forgeId).catch(() => undefined);
  }
  return {
    defaultForgeId: config.default_forge,
    get(forgeId) {
      const host = hosts.get(forgeId);
      if (host === undefined) throw new ComposeError(`forge ${forgeId} is not configured`);
      return host;
    },
    ids: () => [...hosts.keys()],
  };
}

/**
 * What GitHub shows about the credential a served repository would use.
 * It only reads. An App is asked with its own key (GET the installation),
 * never by creating an installation token. A personal token is asked with
 * GET /repos/{owner}/{repo}. A failure is `no` or `unreadable`; the error
 * text is dropped.
 */
export interface ShownAccess {
  readonly signedIn: "yes" | "no" | "unreadable";
  /** A personal token whose repository answer could be read. */
  readonly reach?: "writes" | "reads-only" | "unproven";
  /** Whether that answer included the merge settings. */
  readonly mergeSettings?: boolean;
  /** An App whose installation could be read: which uses its permissions cover. Null: GitHub did not say. */
  readonly appUses?: AppUses | null;
}

/** The uses of a token that an App's permissions cover. */
export type AppUses = Readonly<Record<"read" | "post" | "git-push" | "write" | "checks", boolean>>;

/** GitHub refuses a token when one permission is missing, so a use needs all of its own. */
function appUses(granted: ReadonlyMap<string, string>): AppUses {
  const covers = (use: keyof AppUses): boolean =>
    Object.entries(GITHUB_TOKEN_PERMISSIONS[use]).every(([name, level]) => {
      const has = granted.get(name);
      return has === "write" || has === "admin" || (level === "read" && has === "read");
    });
  return {
    read: covers("read"),
    post: covers("post"),
    "git-push": covers("git-push"),
    write: covers("write"),
    checks: covers("checks"),
  };
}

/** Sign-in failed closed (hidden or forbidden), as opposed to no answer at all. */
function refused(error: unknown): boolean {
  return error instanceof HostError && (error.kind === "not_found" || error.kind === "forbidden");
}

/** The read behind one code-host line of `hail doctor`. */
export async function shownAccess(
  forgeId: string,
  config: HailConfig,
  repo: RepoRef,
  deps: ForgeDeps,
): Promise<ShownAccess> {
  const forge = config.forges[forgeId];
  if (forge === undefined || forge.kind !== "github") return { signedIn: "unreadable" };
  const apiUrl = forge.base_url ?? DEFAULT_API_URL;
  let tokens: GitHubTokenSet;
  try {
    tokens = await githubTokens(forgeId, forge, apiUrl, deps);
  } catch {
    return { signedIn: "unreadable" };
  }
  if (tokens.grantedPermissions !== undefined) {
    try {
      const granted = await tokens.grantedPermissions(repo);
      return { signedIn: "yes", appUses: granted === null ? null : appUses(granted) };
    } catch (error) {
      return { signedIn: refused(error) ? "no" : "unreadable" };
    }
  }
  const transport = new FetchTransport({
    baseUrl: apiUrl,
    fetch: deps.fetch,
    clock: deps.clock,
    tokens: tokens.write,
    defaultHeaders: githubApiHeaders(),
    ...(deps.onDateHeader === undefined ? {} : { onDateHeader: deps.onDateHeader }),
  });
  try {
    const answer = await transport.request({ method: "GET", path: repoPath(repo), repo });
    const access = await tokens.write.token({ repo });
    const reach = readTokenReach(answer, { classic: isClassicToken(access.value) });
    return { signedIn: "yes", reach: reach.kind, mergeSettings: seesMergeSettings(answer.json) };
  } catch (error) {
    return { signedIn: refused(error) ? "no" : "unreadable" };
  }
}

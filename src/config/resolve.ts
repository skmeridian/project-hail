import type { z } from "zod";
import { checkInstallation, settleDefaultForge } from "./checks/installation.js";
import { checkRepo, checkSeat } from "./checks/repo.js";
import { checkSecrets } from "./checks/secrets.js";
import { IssueList } from "./issues.js";
import { deepFreeze, hasPath, isPlainObject, mergeOverrides } from "./merge.js";
import { DEFAULT_PERMISSIONS } from "./schema/access.js";
import { uniqueAccounts } from "./schema/primitives.js";
import { repoSettings } from "./schema/root.js";
import type { root } from "./schema/root.js";
import { siteSetting } from "./siteSettingList.js";
import type { AuthzConfig, HailConfig, RepoConfig } from "./types.js";

type Root = z.output<typeof root>;

/** Sections replaced whole by an override instead of merged, because they are tagged unions. */
const REPLACE_WHOLE: ReadonlySet<string> = new Set(["consent"]);

/** Keys of a repository entry that are not settings. */
const ENTRY_ONLY = new Set([...["forge", "enabled", "mode"], "accept_agents_read_worker_files"]);

/**
 * Builds each repository's resolved view and checks the rules that span
 * settings.
 *
 * `parsed` is the schema's output; `raw` is the same document before defaults
 * were applied. Layering works on `raw`: a default that the schema filled in
 * for a repository entry must not override a value the operator set under
 * `defaults`. The layered document is then validated as a whole, so every
 * view has every default applied exactly once.
 *
 * @returns the frozen configuration, or the problems found.
 */
export function resolveConfig(
  parsed: Root,
  raw: unknown,
): { readonly config: HailConfig } | { readonly issues: IssueList } {
  const issues = new IssueList();
  const defaultForge = settleDefaultForge(parsed, issues);
  checkInstallation(parsed, issues);

  const rawRoot = isPlainObject(raw) ? raw : {};
  checkSiteChanges(parsed, issues);
  checkSecrets(rawRoot, issues);
  for (const [id, reviewer] of Object.entries(parsed.reviewers)) {
    if (reviewer.type !== "agent") continue;
    checkSeat(reviewer, parsed.agents, (path, message) => {
      issues.add(["reviewers", id, ...path], message);
    });
  }
  const owned = parsed.routing.owned_repos?.map((slug) => slug.toLowerCase());
  const rawDefaults = rawRoot["defaults"] ?? {};
  const rawRepos = isPlainObject(rawRoot["repos"]) ? rawRoot["repos"] : {};
  const configured = new Set(Object.keys(parsed.repos).map((slug) => slug.toLowerCase()));
  for (const [kind, readers] of [
    ["push", parsed.website?.push?.readers],
    ["local", parsed.website?.local?.readers],
  ] as const) {
    const readersSeen = new Set<string>();
    readers?.forEach(({ accounts, repos: views }, index) => {
      const at = ["website", kind, "readers", index];
      accounts.forEach((account, which) => {
        if (readersSeen.has(account))
          issues.add([...at, "accounts", which], "is listed already; an account has one view");
        readersSeen.add(account);
      });
      if (views === "all") return;
      views.forEach((name, which) => {
        if (!configured.has(name.toLowerCase()))
          issues.add([...at, "repos", which], "must name a repository under repos");
      });
    });
  }
  const repos: Record<string, RepoConfig> = {};
  const slugsSeen = new Map<string, string>();

  for (const [slug, entry] of Object.entries(parsed.repos)) {
    const rawEntry = rawRepos[slug] ?? {};
    const overrides = isPlainObject(rawEntry)
      ? Object.fromEntries(Object.entries(rawEntry).filter(([key]) => !ENTRY_ONLY.has(key)))
      : {};
    /** A problem belongs to the repository entry when the entry set that value, and to `defaults` otherwise. */
    const report = (path: readonly PropertyKey[], message: string): void => {
      const origin = hasPath(overrides, path) ? ["repos", slug] : ["defaults"];
      issues.add([...origin, ...path], message);
    };

    const twin = slugsSeen.get(slug.toLowerCase());
    if (twin !== undefined) {
      issues.add(
        ["repos", slug],
        `differs from ${twin} only by letter case; list the repository once`,
      );
    }
    slugsSeen.set(slug.toLowerCase(), slug);

    const forgeId = entry.forge ?? defaultForge;
    if (entry.forge !== undefined && !Object.hasOwn(parsed.forges, entry.forge)) {
      issues.add(["repos", slug, "forge"], "names a forge that is not configured under forges");
    }
    const forge = forgeId === null ? undefined : parsed.forges[forgeId];

    const layered = repoSettings.safeParse(mergeOverrides(rawDefaults, overrides, REPLACE_WHOLE));
    if (!layered.success) {
      // Each part was valid alone, so this is rare: an override that only makes sense with other defaults.
      for (const issue of layered.error.issues) report(issue.path, issue.message);
      continue;
    }
    const settings = layered.data;
    checkRepo(settings, parsed, forge, report);
    if (!entry.enabled && entry.mode !== undefined && entry.mode !== "off") {
      issues.add(["repos", slug, "mode"], "contradicts enabled: false; set only mode");
    }
    if (forgeId === null) continue;
    // Hail writes only where the file says so: a repository without a mode is in shadow mode.
    const mode = entry.mode ?? (entry.enabled ? "shadow" : "off");
    repos[slug] = {
      ...viewOf(settings, mode, owned === undefined || owned.includes(slug.toLowerCase())),
      slug,
      forge: forgeId,
      accept_agents_read_worker_files: entry.accept_agents_read_worker_files,
    };
  }

  if (!issues.empty || defaultForge === null) return { issues };
  const installation = omit(parsed, ["defaults", "repos", "default_forge"]);
  const unlisted = viewOf(parsed.defaults, "off", true);
  return { config: deepFreeze({ ...installation, default_forge: defaultForge, repos, unlisted }) };
}

/** What `website.changes` names has to be there, or a limit would hold nothing without a word. */
function checkSiteChanges({ website, agents }: Root, issues: IssueList): void {
  const { max = {}, loosen = [], models = {} } = website?.changes ?? {};
  const at = ["website", "changes"];
  for (const path of Object.keys(max))
    if (siteSetting(path)?.guard !== "cost")
      issues.add([...at, "max", path], "is not a limit that can be raised on the website");
  loosen.forEach((path, index) => {
    if (siteSetting(path)?.guard !== "gate")
      issues.add([...at, "loosen", index], "is not a setting that asks a person");
  });
  for (const agent of Object.keys(models))
    if (!Object.hasOwn(agents, agent))
      issues.add([...at, "models", agent], "must name an agent under agents");
}

/** A repository's settings with everything that is derived from them. */
function viewOf(
  settings: z.output<typeof repoSettings>,
  mode: RepoConfig["mode"],
  owned: boolean,
): HailConfig["unlisted"] {
  const authz = resolveAuthz(settings);
  return {
    ...settings,
    enabled: mode !== "off",
    mode,
    accept_agents_read_worker_files: [],
    owned,
    trust: {
      maintainers: authz.roles.maintainer.users,
      command_authors:
        settings.trust.command_authors === undefined
          ? authz.roles.maintainer.users
          : uniqueAccounts(settings.trust.command_authors),
      // Not a role. Resolution does not fold these accounts into `authz`.
      bot_authors: uniqueAccounts(settings.trust.bot_authors),
      body_trust: settings.trust.body_trust,
    },
    authz,
  };
}

/**
 * Folds the `trust` shorthand into roles and fills in the permission matrix.
 * `trust.maintainers` are maintainers. `trust.command_authors`, when set, are
 * contributors who may issue the review and fix commands; nothing else is
 * lowered, and an explicit `authz.permissions` entry always wins.
 */
function resolveAuthz(settings: z.output<typeof repoSettings>): AuthzConfig {
  const { trust, authz } = settings;
  const authors = trust.command_authors;
  const lowered =
    authors === undefined
      ? {}
      : ({ "command.review": "contributor", "command.fix": "contributor" } as const);
  return {
    ...authz,
    roles: {
      ...authz.roles,
      contributor: {
        ...authz.roles.contributor,
        users: uniqueAccounts(authz.roles.contributor.users, authors ?? []),
      },
      operator: {
        ...authz.roles.operator,
        users: uniqueAccounts(authz.roles.operator.users),
      },
      maintainer: {
        ...authz.roles.maintainer,
        users: uniqueAccounts(trust.maintainers ?? [], authz.roles.maintainer.users),
      },
    },
    blocked: uniqueAccounts(authz.blocked),
    permissions: { ...DEFAULT_PERMISSIONS, ...lowered, ...authz.permissions },
  };
}

function omit<T extends object, K extends keyof T>(value: T, keys: readonly K[]): Omit<T, K> {
  const dropped: readonly PropertyKey[] = keys;
  return Object.fromEntries(
    Object.entries(value).filter(([key]) => !dropped.includes(key)),
  ) as Omit<T, K>;
}

/**
 * What to do with an event for a repository: `live` (act), `shadow` (decide
 * and log, write nothing) or `drop`. An event is dropped before any work when
 * the repository is not listed, is not one this instance owns
 * (`routing.owned_repos`), or is off. Slugs match as in {@link configFor}.
 */
export function routeRepo(config: HailConfig, slug: string): "live" | "shadow" | "drop" {
  const repo = configFor(config, slug);
  return repo === undefined || !repo.owned || repo.mode === "off" ? "drop" : repo.mode;
}

/**
 * The resolved view of one repository, or undefined when it is not listed.
 * Slugs are matched exactly first and then without regard to letter case,
 * because forges treat them case-insensitively. A repository that is not
 * listed is never acted on, so callers must treat undefined as "ignore".
 */
export function configFor(config: HailConfig, slug: string): RepoConfig | undefined {
  if (Object.hasOwn(config.repos, slug)) return config.repos[slug];
  const wanted = slug.toLowerCase();
  const match = Object.keys(config.repos).find((key) => key.toLowerCase() === wanted);
  return match === undefined ? undefined : config.repos[match];
}

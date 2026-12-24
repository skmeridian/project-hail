import type { z } from "zod";
import { checkInstallation, settleDefaultForge } from "./checks/installation.js";
import { checkRepo } from "./checks/repo.js";
import { IssueList } from "./issues.js";
import { deepFreeze, hasPath, isPlainObject, mergeOverrides } from "./merge.js";
import { repoSettings } from "./schema/root.js";
import type { root } from "./schema/root.js";
import type { HailConfig, RepoConfig } from "./types.js";

type Root = z.output<typeof root>;

/** Sections replaced whole by an override instead of merged, because they are tagged unions. */
const REPLACE_WHOLE: ReadonlySet<string> = new Set(["consent"]);

/** Keys of a repository entry that are not settings. */
const ENTRY_ONLY = new Set(["forge", "enabled"]);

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
  const rawDefaults = rawRoot["defaults"] ?? {};
  const rawRepos = isPlainObject(rawRoot["repos"]) ? rawRoot["repos"] : {};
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
    const maintainers = settings.trust.maintainers;
    if (forgeId === null || maintainers === undefined) continue;
    repos[slug] = {
      ...settings,
      slug,
      forge: forgeId,
      enabled: entry.enabled,
      trust: {
        maintainers,
        command_authors: settings.trust.command_authors ?? maintainers,
        body_trust: settings.trust.body_trust,
      },
    };
  }

  if (!issues.empty || defaultForge === null) return { issues };
  const installation = omit(parsed, ["defaults", "repos", "default_forge"]);
  return { config: deepFreeze({ ...installation, default_forge: defaultForge, repos }) };
}

function omit<T extends object, K extends keyof T>(value: T, keys: readonly K[]): Omit<T, K> {
  const dropped: readonly PropertyKey[] = keys;
  return Object.fromEntries(
    Object.entries(value).filter(([key]) => !dropped.includes(key)),
  ) as Omit<T, K>;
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

import { SITE_SETTINGS } from "../../config/siteSettingList.js";
import { sourcesOf } from "../../config/siteSettings.js";
import type { HailConfig } from "../../config/types.js";
import type { FailoverEntry } from "../../config/seats.js";
import type { Db } from "../../core/db.js";
import { siteTreeOf } from "../../core/siteTree.js";
import type { SiteTreeRead } from "../../core/siteTree.js";
import type { JsonValue } from "../../core/types/json.js";
import { isSiteRefusal } from "../../util/siteRefusal.js";
import { wrongFact } from "../../web/wire.js";
import type { SiteFacts } from "../../web/wire.js";
import { layer } from "./siteConfig.js";

export interface SiteChangeRow {
  readonly id: string;
  readonly state: "waiting" | "applied" | "refused";
  readonly reason: string | null;
  readonly received_at: Date | string;
  readonly settled_at: Date | string | null;
}

const get = (root: unknown, path: string): unknown => {
  let value = root;
  for (const part of path.split(".")) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
    value = (value as Record<string, unknown>)[part];
  }
  return value;
};

const jsonCopy = (value: unknown): unknown => {
  if (value === undefined) return null;
  try {
    return JSON.parse(JSON.stringify(value)) as unknown;
  } catch {
    return null;
  }
};

const holds = (repos: "all" | readonly string[], repo: string): boolean =>
  repos === "all" || repos.some((name) => name.toLowerCase() === repo.toLowerCase());

type Readers = readonly {
  readonly accounts: readonly string[];
  readonly repos: "all" | readonly string[];
}[];

/** Builds the bounded, closed-list facts that accompany a status report. */
export function siteFactsOf(input: {
  readonly raw: unknown;
  readonly file: HailConfig;
  readonly tree: SiteTreeRead;
  readonly rows: readonly SiteChangeRow[];
  /** Who may see what at the site these facts are for. */
  readonly readers: Readers;
  readonly now: Date;
}): SiteFacts {
  const { raw, file, tree, rows, readers, now } = input;
  const config = file.website?.changes;
  const revision = tree.state === "tree" ? tree.tree.revision : 0;
  const people = (config?.accounts ?? []).flatMap((account) => {
    const repositories = readers
      .filter(({ accounts }) => accounts.includes(account))
      .flatMap(({ repos }) =>
        Object.entries(file.repos)
          .filter(([repo, value]) => value.enabled && holds(repos, repo))
          .map(([repo]) => repo),
      );
    return repositories.length === 0
      ? []
      : [{ account, repositories: [...new Set(repositories)].sort().slice(0, 200) }];
  });
  const effective = layer(raw, tree, now);
  const validTree = tree.state !== "unreadable" && effective.state !== "refused";
  const active =
    validTree && tree.state === "tree"
      ? tree.tree.changes
          .filter(({ until }) => until === null || new Date(until).getTime() > now.getTime())
          .map(({ repo, path, value, by, at, until }) => ({
            repo,
            path,
            value,
            by,
            at: new Date(at),
            until: until === null ? null : new Date(until),
          }))
      : [];
  const valueOf = (repo: string | null, path: string): unknown =>
    jsonCopy(get(repo === null ? effective.config.unlisted : effective.config.repos[repo], path));
  const all = new Map<string, string>();
  const settings = sourcesOf(raw, active, now).flatMap(
    ({ repo, path, source, change, covers, beaten }) => {
      const value = valueOf(repo, path);
      const told = JSON.stringify([value, source]);
      // The one for all comes first. A repository is named where it differs or was changed itself.
      if (repo === null) all.set(path, told);
      else if (all.get(path) === told && change?.repo !== repo) return [];
      const { by = null, at = null, until = null } = change ?? {};
      return [{ repo, path, value, source, by, at, until, covers, beaten }];
    },
  );
  const agents = Object.keys(file.agents)
    .sort()
    .map((name) => {
      const models = new Set(file.website?.changes?.models?.[name] ?? []);
      const add = (agents: readonly string[], model: string | undefined): void => {
        if (agents.includes(name) && model !== undefined) models.add(model);
      };
      const addBackups = (entries: readonly FailoverEntry[] | undefined): void => {
        for (const entry of entries ?? [])
          if (typeof entry !== "string") add([entry.agent], entry.model);
      };
      for (const repo of Object.values(file.repos))
        for (const role of Object.values(repo.roles)) {
          if (role === undefined) continue;
          const seat = [...role.agents, ...(role.pinned === undefined ? [] : [role.pinned])];
          add(seat, role.model);
          addBackups(role.failover);
          for (const rule of role.when) {
            add(rule.agents ?? seat, rule.model);
            addBackups(rule.failover);
          }
        }
      return { name, models: [...models].sort().slice(0, 50) };
    })
    .slice(0, 50);
  const max = Object.fromEntries(
    Object.entries(config?.max ?? {}).filter(([path]) =>
      SITE_SETTINGS.some((item) => item.path === path),
    ),
  );
  const results = rows.map(({ id, state, reason, received_at, settled_at }) => ({
    ...{ id, state: state === "waiting" ? ("received" as const) : state },
    reason: isSiteRefusal(reason) ? reason : null,
    at: new Date(settled_at ?? received_at),
  }));
  let facts: SiteFacts = {
    revision,
    state: !validTree ? "refused" : "on",
    people,
    settings,
    agents,
    max,
    loosen: (config?.loosen ?? []).filter((path) =>
      SITE_SETTINGS.some((item) => item.path === path),
    ),
    results,
  };
  if (Buffer.byteLength(JSON.stringify(facts), "utf8") > 64 * 1024)
    facts = { ...facts, state: "too-large", settings: [], agents: [], max: {}, loosen: [] };
  return facts;
}

/**
 * The same from the database: the stored changes, and what became of the
 * messages of the last day. `wrong` names a value that no website takes.
 * Throws for a login that is not in `hail_publisher`.
 */
export async function readSiteFacts(
  db: Db,
  raw: unknown,
  file: HailConfig,
  readers: Readers,
  now: Date,
): Promise<{ readonly facts: SiteFacts; readonly wrong: string | null }> {
  const stored = await db.query<{ readonly value: JsonValue }>(
    "SELECT value FROM hail_site.runtime_config",
  );
  const { rows } = await db.query<SiteChangeRow>(
    `SELECT id, state, reason, received_at, settled_at FROM hail_site.site_change
      WHERE received_at > now() - interval '1 day' ORDER BY received_at DESC, id LIMIT 500`,
  );
  const facts = siteFactsOf({
    ...{ raw, file, readers, now, rows },
    tree: siteTreeOf(stored.rows),
  });
  return { facts, wrong: wrongFact(facts) };
}

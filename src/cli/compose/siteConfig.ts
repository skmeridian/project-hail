import { loadConfig } from "../../config/load.js";
import type { ConfigOrigin } from "../../config/load.js";
import { parseConfig, readYaml } from "../../config/parse.js";
import { judgeChanges } from "../../config/siteSettings.js";
import type { SiteChange, SiteProblem } from "../../config/siteSettings.js";
import { siteSetting } from "../../config/siteSettingList.js";
import type { HailConfig } from "../../config/types.js";
import type { ConnectOptions, Db } from "../../core/db.js";
import { readSiteTree } from "../../core/siteTree.js";
import type { SiteTreeRead } from "../../core/siteTree.js";
import type { LogFields } from "../../core/types.js";
import { ENV_DATABASE_URL } from "./base.js";
import { ComposeError } from "./runtime.js";
import type { HostRuntime } from "./runtime.js";

/** A change as it lies in the database, with real times. */
export function changesOf(read: SiteTreeRead): SiteChange[] {
  if (read.state !== "tree") return [];
  return read.tree.changes.map(({ repo, path, value, by, at, until }) => ({
    ...{ repo, path, value, by },
    at: new Date(at),
    until: until === null ? null : new Date(until),
  }));
}

export interface Layered {
  /** With the changes, or the file alone when they are not used. */
  readonly config: HailConfig;
  /**
   * `off`: the file does not allow changes, and nobody looked for any.
   * `file-only`: there is none now. `refused`: they cannot be used, so the
   * file counts alone and a person has to look.
   */
  readonly state: "off" | "file-only" | "applied" | "refused";
  /** Of what lies in the database. 0: nothing yet. */
  readonly revision: number;
  /** When the next change ends by itself. */
  readonly changesAt: Date | null;
  readonly problems: readonly SiteProblem[];
}

/**
 * Lays the stored changes on top of a file. Changes that cannot be read are
 * refused, never taken for none.
 *
 * @throws {ConfigError} when the file itself is not valid.
 */
export function layer(raw: unknown, read: SiteTreeRead, now: Date): Layered {
  const config = parseConfig(raw);
  const revision = read.state === "tree" ? read.tree.revision : 0;
  const off = config.website?.changes?.enabled !== true;
  const alone = { config, revision, changesAt: null, problems: [] };
  if (off) return { ...alone, state: "off" };
  if (read.state === "unreadable") {
    const sentence = "The changes in the database cannot be read.";
    return { ...alone, state: "refused", problems: [{ code: "conflict", sentence }] };
  }
  const live = changesOf(read).filter(({ until }) => until === null || until > now);
  if (live.length === 0) return { ...alone, state: "file-only" };
  const ends = live.flatMap(({ until }) => (until === null ? [] : [until.getTime()]));
  const changesAt = ends.length === 0 ? null : new Date(Math.min(...ends));
  const judged = judgeChanges(raw, live, now);
  return judged.ok
    ? { ...alone, changesAt, state: "applied", config: judged.config }
    : { ...alone, changesAt, state: "refused", problems: judged.problems };
}

/** For the log: which settings this process runs with. */
export const siteFields = ({ state, revision }: Layered): LogFields => ({
  website_changes: state,
  website_revision: revision,
});

/** Why the changes are refused: fixed words and paths of the closed list only, because the rest came over the network. */
export function siteRefusal({ revision, problems }: Layered): LogFields {
  const paths = problems.flatMap(({ change }) =>
    change !== undefined && siteSetting(change.path) !== undefined ? [change.path] : [],
  );
  return {
    revision,
    reasons: [...new Set(problems.map(({ code }) => code))].sort(),
    paths: [...new Set(paths)].sort(),
  };
}

/** What `core` keeps of the changes. One read on a connection of its own. */
export async function readStoredChanges(
  runtime: Pick<HostRuntime, "env" | "connectDb">,
  schema?: string,
): Promise<SiteTreeRead> {
  const db = openForSettings(runtime, schema);
  try {
    return await readSiteTree(db);
  } finally {
    await db.close().catch(() => undefined);
  }
}

/** @throws {ComposeError} without the name of the database. */
export function openForSettings(
  {
    env,
    connectDb,
  }: { readonly env: HostRuntime["env"]; readonly connectDb: (options: ConnectOptions) => Db },
  schema?: string,
): Db {
  const connectionString = env[ENV_DATABASE_URL]?.trim() ?? "";
  if (connectionString === "") throw new ComposeError(`${ENV_DATABASE_URL} is not set`);
  return connectDb({
    ...{ connectionString, maxConnections: 1 },
    ...(schema === undefined ? {} : { schema }),
  });
}

/** What a process runs with that stays up, and the way to look again. */
export interface FollowedSite extends Layered {
  /** The same once more, from what the file and the database hold then. */
  readonly again: () => Promise<Layered>;
}

export interface SiteConfig extends FollowedSite {
  readonly origin: ConfigOrigin;
  /** Reads another text of the same file in the same way, for a process that follows it. */
  readonly parse: (text: string) => HailConfig;
}

/**
 * The configuration for every command that has the database: the file, and on
 * top of it what people changed on the website.
 *
 * Where the file does not allow changes, the database is not asked at all.
 * When it cannot be read otherwise this throws: nobody knows then what is set.
 */
export async function loadSiteConfig(
  runtime: HostRuntime,
  options: { readonly path?: string; readonly schema?: string },
): Promise<SiteConfig> {
  const { config, raw, origin } = await loadConfig({
    ...{ env: runtime.env, files: runtime.files },
    ...(options.path === undefined ? {} : { path: options.path }),
  });
  const none: SiteTreeRead = { state: "none" };
  const read =
    config.website?.changes?.enabled === true
      ? await readStoredChanges(runtime, options.schema)
      : none;
  const now = (): Date => runtime.clock.now();
  return {
    ...{ ...layer(raw, read, now()), origin },
    parse: (text) => layer(readYaml(text), read, now()).config,
    again: () => loadSiteConfig(runtime, options),
  };
}

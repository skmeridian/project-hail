import type { Db } from "./db.js";
import { lockRuntimeKey, writeRuntimeKey } from "./runtimeConfig.js";
import type { JsonValue } from "./types.js";

/** Where the settings that people changed on the website lie, as one value. */
export const SITE_TREE_KEY = "site.settings";

/** One changed setting. Times are ISO texts in UTC. What it means is for `config` to say. */
export interface StoredSiteChange {
  readonly id?: string;
  /** Null: for all repositories. */
  readonly repo: string | null;
  readonly path: string;
  readonly value: JsonValue;
  /** Account id of the person. */
  readonly by: string;
  readonly at: string;
  readonly until: string | null;
}

export interface SiteTree {
  /** Rises by one with every write, a reset too, so that a process can tell that it is behind. */
  readonly revision: number;
  readonly changes: readonly StoredSiteChange[];
}

/** `unreadable` is never the same as `none`: somebody changed something, and nobody can say what. */
export type SiteTreeRead =
  | { readonly state: "none" }
  | { readonly state: "tree"; readonly tree: SiteTree }
  | { readonly state: "unreadable" };

type Fields = Readonly<Record<string, JsonValue>>;

const isFields = (value: JsonValue | undefined, allowed: readonly string[]): value is Fields =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  Object.keys(value).every((key) => allowed.includes(key));
const isText = (value: JsonValue | undefined): value is string =>
  typeof value === "string" && value !== "";
function isTime(value: JsonValue | undefined): value is string {
  if (typeof value !== "string") return false;
  const time = new Date(value);
  return !Number.isNaN(time.getTime()) && time.toISOString() === value;
}

function changeOf(item: JsonValue): StoredSiteChange | null {
  if (!isFields(item, ["id", "repo", "path", "value", "by", "at", "until"])) return null;
  const { id, repo = "", path, value, by, at, until = "" } = item;
  if (id !== undefined && !isText(id)) return null;
  if (repo !== null && !isText(repo)) return null;
  if (until !== null && !isTime(until)) return null;
  if (!isText(path) || value === undefined || !isText(by) || !isTime(at)) return null;
  return { ...(id === undefined ? {} : { id }), repo, path, value, by, at, until };
}

/** Pure. Anything that this build does not know in every part is unreadable. */
export function parseSiteTree(value: JsonValue | null): SiteTreeRead {
  if (value === null) return { state: "none" };
  if (!isFields(value, ["version", "revision", "changes"])) return { state: "unreadable" };
  const { version, revision, changes: items } = value;
  if (version !== 1 || !isRevision(revision) || !Array.isArray(items))
    return { state: "unreadable" };
  const changes = (items as readonly JsonValue[]).map(changeOf);
  if (!changes.every((change) => change !== null)) return { state: "unreadable" };
  return { state: "tree", tree: { revision, changes } };
}

const isRevision = (value: JsonValue | undefined): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

export async function readSiteTree(db: Db): Promise<SiteTreeRead> {
  const { rows } = await db.retry("replay-safe", () =>
    db.query<{ value: JsonValue }>("SELECT value FROM runtime_config WHERE key = $1", [
      SITE_TREE_KEY,
    ]),
  );
  return siteTreeOf(rows);
}

/** Of the row under the key, or none. A row that holds nothing is no missing row: something wrote it. */
export function siteTreeOf([row]: readonly { readonly value: JsonValue }[]): SiteTreeRead {
  if (row === undefined) return { state: "none" };
  return row.value === null ? { state: "unreadable" } : parseSiteTree(row.value);
}

/**
 * Takes all changes away, also ones that cannot be read. The old value stays
 * in the audit.
 *
 * @returns the new revision, and how many changes went. Null: they could not be counted.
 */
export function resetSiteTree(
  db: Db,
  actor: string,
): Promise<{ readonly revision: number; readonly removed: number | null }> {
  return db.retry("no-replay", () =>
    db.transaction(async (tx) => {
      const old = await lockRuntimeKey(tx, SITE_TREE_KEY);
      const read = parseSiteTree(old);
      const revision = nextRevision(old);
      await writeRuntimeKey(tx, SITE_TREE_KEY, old, { version: 1, revision, changes: [] }, actor);
      const removed = read.state === "tree" ? read.tree.changes.length : null;
      return { revision, removed: read.state === "none" ? 0 : removed };
    }),
  );
}

/** One more than what is there. Where no number can be read, the seconds since 1970: more than any count. */
function nextRevision(old: JsonValue | null): number {
  if (old === null) return 1;
  const last =
    typeof old === "object" && !Array.isArray(old) ? (old as Fields)["revision"] : undefined;
  return isRevision(last) && last < Number.MAX_SAFE_INTEGER
    ? last + 1
    : Math.floor(Date.now() / 1000);
}

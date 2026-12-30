import { judgeChanges } from "../../config/siteSettings.js";
import type { SiteProblemCode } from "../../config/siteSettings.js";
import type { HailConfig } from "../../config/types.js";
import type { SiteTreeRead, StoredSiteChange } from "../../core/siteTree.js";
import type { JsonValue } from "../../core/types.js";
import type { ForgePermission } from "../../forge/types.js";
import type {
  ChangeEntry,
  ChangeMessage,
  ChangeMessageReason,
  OrderEntry,
} from "../../web/changeMessage.js";
import { changesOf } from "./siteConfig.js";

/** Why a message of the website is not followed. A closed list; the website has the words for it. */
export type SiteRefusal =
  | (ChangeMessageReason | SiteProblemCode)
  | ("not-allowed" | "unreadable" | "changed-meanwhile" | "no-rights" | "nothing")
  /** Of an issue or pull request that was moved. */
  | ("not-found" | "finished");

/** What the person may do in a repository. `unread`: nobody could say. */
export type SiteRights = ReadonlyMap<string, ForgePermission | "unread">;

export interface SiteMessageFacts {
  /** The configuration file as it is now, and what it means. */
  readonly raw: unknown;
  readonly file: HailConfig;
  readonly tree: SiteTreeRead;
  /** Of the row the message lies in. */
  readonly rowId: string;
  readonly now: Date;
  /** By repository, as the file writes it. */
  readonly rights: SiteRights;
}

export type SiteMessageRuling =
  | { readonly apply: readonly StoredSiteChange[] }
  /** Issues and pull requests to move, when they still are as the person saw them. */
  | { readonly order: readonly OrderEntry[] }
  | { readonly refuse: SiteRefusal }
  /** The rights in these repositories have to be asked for first. */
  | { readonly ask: readonly string[] }
  | "wait";

export const revisionOf = (tree: SiteTreeRead): number =>
  tree.state === "tree" ? tree.tree.revision : 0;

/**
 * Pure. What becomes of a message whose signature is good. The signature says
 * only that the website sent it, and the website could be in the wrong hands,
 * so everything else is checked here, against the file and the changes as they
 * are now. A stranger is told nothing but `not-allowed`.
 *
 * Invariant: a message is followed as a whole or not at all.
 */
export function judgeSiteMessage(
  message: ChangeMessage,
  facts: SiteMessageFacts,
): SiteMessageRuling {
  const { file, now } = facts;
  if (message.id !== facts.rowId) return { refuse: "shape" };
  if (file.website?.changes?.enabled !== true) return { refuse: "off" };
  if (!file.website.changes.accounts.includes(message.account)) return { refuse: "not-allowed" };
  if (message.order !== undefined) {
    const { order } = message;
    if (order.some(({ repo }) => !Object.hasOwn(file.repos, repo))) return { refuse: "repository" };
    const moved = new Set(
      order.map((entry) => JSON.stringify([entry.repo, entry.kind, entry.number])),
    );
    if (moved.size !== order.length) return { refuse: "twice" };
    const open = missingRights(
      order.map(({ repo }) => repo),
      facts,
    );
    if (open !== null) return open;
    const changes = order.some(({ seen, to }) => !sameOrder(seen, to));
    return changes ? { order } : { refuse: "nothing" };
  }
  if (facts.tree.state === "unreadable") return { refuse: "unreadable" };
  if (revisionOf(facts.tree) !== message.revision) return { refuse: "changed-meanwhile" };
  const wrong = wrongEntry(message.set, file, now);
  if (wrong !== null) return { refuse: wrong };
  return (
    missingRights(
      message.set.map(({ repo }) => repo),
      facts,
    ) ?? judgeSettings(message, message.set, facts)
  );
}

/** Whether both say the same place. */
export const sameOrder = (a: OrderEntry["seen"], b: OrderEntry["seen"]): boolean =>
  a?.kind === b?.kind && a?.position === b?.position;

/**
 * What is open about the person's rights, or null when they are enough: at
 * least `maintain` in each repository named, and `admin` in every served one
 * for what reaches them all (null).
 */
function missingRights(
  repos: readonly (string | null)[],
  { file, rights }: SiteMessageFacts,
): SiteMessageRuling | null {
  const served = Object.entries(file.repos).flatMap(([slug, { enabled }]) => (enabled ? slug : []));
  const forAll = repos.includes(null);
  const needed = [...new Set([...(forAll ? served : []), ...repos.flatMap((repo) => repo ?? [])])];
  const open = needed.filter((slug) => !rights.has(slug));
  if (open.length > 0) return { ask: open };
  const enough = (slug: string): boolean => {
    const level = rights.get(slug);
    return level === "admin" || (level === "maintain" && !(forAll && served.includes(slug)));
  };
  // A clear no counts although something else could not be read.
  if (needed.some((slug) => rights.get(slug) !== "unread" && !enough(slug))) {
    return { refuse: "no-rights" };
  }
  return needed.some((slug) => rights.get(slug) === "unread") ? "wait" : null;
}

function judgeSettings(
  message: ChangeMessage,
  set: readonly ChangeEntry[],
  { raw, tree, now }: SiteMessageFacts,
): SiteMessageRuling {
  const live = (tree.state === "tree" ? tree.tree.changes : []).filter(
    ({ until }) => until === null || new Date(until) > now,
  );
  const next = set.reduce<readonly StoredSiteChange[]>(
    (changes, entry) => put(changes, entry, message),
    live,
  );
  if (sameSettings(live, next)) return { refuse: "nothing" };
  const judged = judgeChanges(
    raw,
    changesOf({ state: "tree", tree: { revision: message.revision, changes: next } }),
    now,
  );
  return judged.ok ? { apply: next } : { refuse: judged.problems[0]?.code ?? "conflict" };
}

function wrongEntry(
  set: readonly ChangeEntry[],
  { repos }: HailConfig,
  now: Date,
): SiteRefusal | null {
  if (set.some(({ repo }) => repo !== null && !Object.hasOwn(repos, repo))) return "repository";
  if (set.some(({ until }) => until !== null && new Date(until) <= now)) return "value";
  const places = new Set(set.map(({ repo, path }) => JSON.stringify([repo, path])));
  return places.size === set.length ? null : "twice";
}

/** The list with one entry put in its place, or taken out. */
function put(
  changes: readonly StoredSiteChange[],
  { repo, path, value, remove, until }: ChangeEntry,
  { id, account: by, at }: ChangeMessage,
): readonly StoredSiteChange[] {
  const others = changes.filter((change) => change.repo !== repo || change.path !== path);
  // `readMessage` let only JSON through.
  return remove === true
    ? others
    : [...others, { id, repo, path, value: value as JsonValue, by, at, until }];
}

/** Whether both lists set the same, whoever set it and in whatever order. */
function sameSettings(a: readonly StoredSiteChange[], b: readonly StoredSiteChange[]): boolean {
  const told = (list: readonly StoredSiteChange[]) =>
    list.map(({ repo, path, value, until }) => JSON.stringify([repo, path, value, until])).sort();
  return JSON.stringify(told(a)) === JSON.stringify(told(b));
}

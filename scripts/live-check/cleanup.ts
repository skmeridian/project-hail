/** Takes away what the tool made in the test repository, in this run or in an earlier one. */
import { encodeRefPath, repoPath } from "../../src/forge/github/api.js";
import type { GitHubApi, RestCall } from "../../src/forge/github/api.js";
import { optString, reqInt, reqString } from "../../src/forge/github/json.js";
import type { WritePacer } from "../../src/forge/github/pacing.js";
import { isHostError } from "../../src/forge/types.js";
import type { RepoRef } from "../../src/forge/types.js";
import { foundItem, isOwnTip } from "./inventory.js";
import { OWN_PREFIX, isByApp, isOwn } from "./safety.js";

const WHAT = "the test repository";

/** Whose things are taken away. */
export interface Owner {
  readonly appId: number;
  /** The account the App writes as; null when the code host does not say. */
  readonly selfId: number | null;
  readonly defaultBranch: string;
  /**
   * The run that just ended. Its branches are its own by name: the code host
   * itself wrote the last commit of some, as an update or a merge.
   */
  readonly run?: string;
}

/** What a cleanup did, in counts. */
export interface Cleaned {
  readonly removed: Readonly<Record<string, number>>;
  /** What could not be removed or listed, in fixed words with the kind of the error. */
  readonly failed: readonly string[];
  /** Pull requests of the tool. The code host has no way to delete one, so they stay, closed. */
  readonly closedPulls: number;
}

/** An error without its text, which may quote an address or an answer. */
export const kindOf = (error: unknown): string =>
  isHostError(error) ? error.kind : error instanceof Error ? error.name : "error";

/** One kind of thing to take away. */
interface Kind {
  readonly name: string;
  readonly list: string;
  /** Whether it is the tool's own and still there to remove. */
  readonly mine: (item: unknown) => boolean | Promise<boolean>;
  readonly removal: (item: unknown) => Pick<RestCall, "method" | "path" | "body">;
}

/**
 * Removes the tool's own comments, closes its pull requests and deletes its
 * branches and labels. What fails stops nothing else and is reported; a
 * second cleanup does what is left. Safe to repeat.
 *
 * Invariant: a comment or pull request goes only when the code host says that
 * the App wrote it, a branch only when its name is the tool's and its last
 * commit the App's. A label goes by its name alone: nobody says who made it.
 */
export async function cleanUp(
  api: GitHubApi,
  repo: RepoRef,
  owner: Owner,
  pacer: WritePacer,
  /** Takes one of the tool's pull requests out of the queue. A failure is recorded and cleanup goes on. */
  leaveQueue?: (number: number) => Promise<void>,
): Promise<Cleaned> {
  const base = repoPath(repo);
  const byApp = (item: unknown): boolean => isByApp(foundItem(item), owner.appId, owner.selfId);
  const named =
    (prefix: string) =>
    (item: unknown): boolean =>
      reqString(item, "name", WHAT).startsWith(prefix);
  const comments = (name: string, path: string): Kind => ({
    ...{ name, list: path, mine: byApp },
    removal: (item) => ({ method: "DELETE", path: `${path}/${String(reqInt(item, "id", WHAT))}` }),
  });
  const ownPull = (item: unknown): boolean =>
    isOwn({ ...foundItem(item), isPullRequest: true }, owner.appId, owner.selfId);
  let pulls = 0;
  let defaultTip: string | null = null;
  let foreignTips = 0;
  const kinds: readonly Kind[] = [
    comments("comments", "/issues/comments"),
    comments("review comments", "/pulls/comments"),
    {
      name: "open pull requests",
      list: "/pulls",
      mine: (item) => {
        if (!ownPull(item)) return false;
        pulls += 1;
        return reqString(item, "state", WHAT) === "open";
      },
      removal: (item) => ({
        method: "PATCH",
        path: `/pulls/${String(reqInt(item, "number", WHAT))}`,
        body: { state: "closed" },
      }),
    },
    {
      ...{ name: "branches", list: "/branches" },
      mine: async (item) => {
        if (!named(OWN_PREFIX)(item)) return false;
        const name = reqString(item, "name", WHAT);
        const tip = reqString(item, "commit.sha", WHAT);
        const ofRun = owner.run !== undefined && name.startsWith(`${OWN_PREFIX}${owner.run}/`);
        const own =
          ofRun ||
          (await isOwnTip(api, repo, tip, {
            defaultTip,
            selfId: owner.selfId,
            name,
            ...(owner.run === undefined ? {} : { run: owner.run }),
          }));
        if (!own) foreignTips += 1;
        return own;
      },
      removal: (item) => ({
        method: "DELETE",
        path: `/git/refs/heads/${encodeRefPath(reqString(item, "name", WHAT))}`,
      }),
    },
    {
      ...{ name: "labels", list: "/labels", mine: named(OWN_PREFIX) },
      removal: (item) => ({
        method: "DELETE",
        path: `/labels/${encodeURIComponent(reqString(item, "name", WHAT))}`,
      }),
    },
  ];

  const removed: Record<string, number> = {};
  const failed: string[] = [];
  for (const { name, list, mine, removal } of kinds) {
    removed[name] = 0;
    const own: unknown[] = [];
    try {
      const query = list === "/pulls" ? { state: "all" } : {};
      const all = await api.paginate({ method: "GET", path: `${base}${list}`, repo, query });
      if (list === "/branches") {
        const main = all.find((item) => reqString(item, "name", WHAT) === owner.defaultBranch);
        defaultTip = optString(main, "commit.sha", WHAT) ?? null;
      }
      for (const item of all) if (await mine(item)) own.push(item);
    } catch (error) {
      failed.push(`the list of ${name} could not be read (${kindOf(error)})`);
      continue;
    }
    for (const item of own) {
      try {
        if (leaveQueue !== undefined && name === "open pull requests") {
          try {
            await leaveQueue(reqInt(item, "number", WHAT));
          } catch (error) {
            // Closing still happens. A second cleanup takes the entry out if it is still there.
            if (kindOf(error) !== "not_found") {
              failed.push(`one of the open pull requests, still in the queue (${kindOf(error)})`);
            }
          }
        }
        const { path, ...call } = removal(item);
        await pacer.run(undefined, () => api.rest({ ...call, path: `${base}${path}`, repo }));
        removed[name] += 1;
      } catch (error) {
        // Somebody else, or an answer that got lost, already took it away.
        if (kindOf(error) !== "not_found") failed.push(`one of the ${name} (${kindOf(error)})`);
      }
    }
  }
  if (foreignTips > 0) {
    const what = `${String(foreignTips)} branch(es) under ${OWN_PREFIX}`;
    failed.push(`${what}, left alone: the App did not make the last commit`);
  }
  return { removed, failed, closedPulls: pulls };
}

/** The outcome in words. */
export function describeCleanup({ removed, failed, closedPulls }: Cleaned): string[] {
  const done = Object.entries(removed).map(([name, count]) => `${String(count)} ${name}`);
  return [
    `Cleaned up: ${done.join(", ")}.`,
    ...failed.map((what) => `NOT cleaned up: ${what}`),
    ...(failed.length > 0 ? ["Run the tool again with --clean."] : []),
    `Stays, because no pull request can be deleted: ${String(closedPulls)} pull request(s).`,
  ];
}

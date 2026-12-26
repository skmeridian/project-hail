/** Reads what a repository holds, for the safety check. Only reads. */
import type { GitHubApi, RestCall } from "../../src/forge/github/api.js";
import { repoPath } from "../../src/forge/github/api.js";
import {
  at,
  isRecord,
  optInt,
  optString,
  reqArray,
  reqBool,
  reqInt,
  reqString,
} from "../../src/forge/github/json.js";
import type { RepoRef } from "../../src/forge/types.js";
import { MARKER_PATH, OWN_PREFIX, RULES_BRANCH } from "./safety.js";
import type { FoundItem, Inventory } from "./safety.js";

const WHAT = "GitHub response";

/** What the safety rules look at in an issue, a pull request or a comment. A comment has no title. */
export const foundItem = (item: unknown): FoundItem => ({
  title: optString(item, "title", WHAT) ?? "",
  isPullRequest: isRecord(at(item, "pull_request")),
  appId: optInt(item, "performed_via_github_app.id", WHAT) ?? null,
  openerId: optInt(item, "user.id", WHAT) ?? null,
});

/**
 * A run id, as {@link runLiveCheck} makes one: `r` and then base 36. The
 * segments are what {@link branchesOf} is called with.
 */
const TOOL_BRANCH = new RegExp(
  `^${OWN_PREFIX}r[0-9a-z]+(?:/(?:queue|push|conflict|lost-work|lost-fail))?/(?:base|head)$`,
  "u",
);

/** Whether `name` is exactly a branch name a run of the tool makes. */
export function isToolBranch(name: string): boolean {
  return TOOL_BRANCH.test(name);
}

/**
 * Whether the last commit of a branch is the tool's. The code host names the
 * App's account as its author, or the tip is the default branch's own last
 * commit and the name is this run's or exactly one the tool makes. A branch
 * under the prefix that only points at that commit, and has any other name,
 * is somebody else's.
 *
 * It guards against a person's branch under the tool's prefix, not against
 * somebody who forges an author.
 */
export async function isOwnTip(
  api: GitHubApi,
  repo: RepoRef,
  tip: string,
  {
    defaultTip,
    selfId,
    name,
    run,
  }: {
    readonly defaultTip: string | null;
    readonly selfId: number | null;
    readonly name: string;
    /** The run that is being cleaned up. Absent while the repository is only being read. */
    readonly run?: string;
  },
): Promise<boolean> {
  if (tip === defaultTip) {
    const ofRun = run !== undefined && name.startsWith(`${OWN_PREFIX}${run}/`);
    return ofRun || isToolBranch(name);
  }
  if (selfId === null) return false;
  const path = `${repoPath(repo)}/commits/${tip}`;
  return optInt(await api.json({ method: "GET", path, repo }), "author.id", WHAT) === selfId;
}

/**
 * Reads the inventory. `known` is told the id of the repository as soon as it
 * is read, before any list is.
 *
 * @throws when anything cannot be read whole. What was not seen is not ruled out.
 */
export async function readInventory(
  api: GitHubApi,
  repo: RepoRef,
  known: (id: number) => void,
): Promise<Inventory> {
  const base = repoPath(repo);
  const get = (path: string): RestCall => ({ method: "GET", path: `${base}${path}`, repo });
  const facts = await api.json(get(""));
  const id = reqInt(facts, "id", WHAT);
  known(id);
  const defaultBranch = reqString(facts, "default_branch", WHAT);

  const branches = (await api.paginate(get("/branches"))).map((branch) => ({
    name: reqString(branch, "name", WHAT),
    tip: reqString(branch, "commit.sha", WHAT),
  }));
  /** Every file on a branch: its path and the id of its content. */
  const filesOn = async (name: string): Promise<ReadonlyMap<string, string>> => {
    const branch = branches.find((candidate) => candidate.name === name);
    if (branch === undefined) return new Map();
    const tree = await api.json({ ...get(`/git/trees/${branch.tip}`), query: { recursive: 1 } });
    if (reqBool(tree, "truncated", WHAT)) throw new Error("a list of files was cut off");
    return new Map(
      reqArray(tree, "tree", WHAT)
        // A submodule is a `commit`, and foreign like any file.
        .filter((entry) => reqString(entry, "type", WHAT) !== "tree")
        .map((entry) => [reqString(entry, "path", WHAT), reqString(entry, "sha", WHAT)]),
    );
  };
  const files = await filesOn(defaultBranch);
  const markerId = files.get(MARKER_PATH);
  const marker =
    markerId === undefined
      ? null
      : Buffer.from(
          reqString(await api.json(get(`/git/blobs/${markerId}`)), "content", WHAT),
          "base64",
        ).toString("utf8");

  const all = { state: "all" } as const;
  // Pull requests are in this list too, each with the App that opened it.
  const items = (await api.paginate({ ...get("/issues"), query: all })).map(foundItem);
  // Not `identity.whoami`: it names no repository, and an App's token is always for one.
  const viewer = await api.graphql("query { viewer { databaseId } }", {}, { repo });
  const selfId = optInt(viewer, "viewer.databaseId", WHAT) ?? null;
  const defaultTip = branches.find(({ name }) => name === defaultBranch)?.tip ?? null;
  let foreignTips = 0;
  for (const { name, tip } of branches) {
    if (!name.startsWith(OWN_PREFIX)) continue;
    if (!(await isOwnTip(api, repo, tip, { defaultTip, selfId, name }))) foreignTips += 1;
  }
  return {
    ...{ id, defaultBranch, marker, items, selfId, foreignTips },
    slug: reqString(facts, "full_name", WHAT),
    fork: reqBool(facts, "fork", WHAT),
    archived: reqBool(facts, "archived", WHAT),
    branches: branches.map(({ name }) => name),
    files: [...files.keys()],
    rulesFiles: [...(await filesOn(RULES_BRANCH)).keys()],
    tags: (await api.paginate(get("/tags"))).length,
    releases: (await api.paginate(get("/releases"))).length,
  };
}

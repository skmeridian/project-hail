/** Prepares the test repository for the steps, with the few calls the adapter has no use for. */
import { encodeRefPath, repoPath } from "../../src/forge/github/api.js";
import type { GitHubApi } from "../../src/forge/github/api.js";
import { optInt, reqString } from "../../src/forge/github/json.js";
import type { WritePacer } from "../../src/forge/github/pacing.js";
import { isHostError } from "../../src/forge/types.js";
import type { RepoRef } from "../../src/forge/types.js";
import { RULES_CHECK } from "./safety.js";
import type { Bench } from "./steps.js";

const WHAT = "the test repository";

/** The one file a branch of the tool gets. The inventory knows it by its name. */
const fileOf = (branch: string): string => `${branch}.txt`;

/** The set-up side on the real code host. Its writes keep the distance GitHub asks for. */
export function createBench(
  api: GitHubApi,
  repo: RepoRef,
  defaultBranch: string,
  pacer: WritePacer,
  answers: Bench["answers"],
): Bench {
  const base = repoPath(repo);
  const write = (method: "POST" | "PUT", path: string, body: unknown): Promise<unknown> =>
    pacer.run(undefined, () => api.json({ method, path: `${base}${path}`, repo, body }));
  const commit = async (
    branch: string,
    path: string,
    line = "An invented line.",
    blob?: string,
  ): Promise<string> => {
    const made = await write("PUT", `/contents/${encodeRefPath(path)}`, {
      message: "test: an invented change",
      content: Buffer.from(`${line}\n`).toString("base64"),
      branch,
      ...(blob === undefined ? {} : { sha: blob }),
    });
    return reqString(made, "commit.sha", WHAT);
  };
  /** The blob id of `path` on `branch`, or null when the file is not there yet. */
  const blobOf = async (branch: string, path: string): Promise<string | null> => {
    try {
      const found = await api.json({
        method: "GET",
        path: `${base}/contents/${encodeRefPath(path)}`,
        repo,
        query: { ref: branch },
      });
      return reqString(found, "sha", WHAT);
    } catch (error) {
      if (isHostError(error) && error.kind === "not_found") return null;
      throw error;
    }
  };
  /** The file each commit added. */
  const added = new Map<string, string>();
  return {
    answers,
    makeBranch: async (name, from) => {
      const path = `${base}/branches/${encodeRefPath(defaultBranch)}`;
      const start =
        from ?? reqString(await api.json({ method: "GET", path, repo }), "commit.sha", WHAT);
      await write("POST", "/git/refs", { ref: `refs/heads/${name}`, sha: start });
      const sha = await commit(name, fileOf(name));
      added.set(sha, fileOf(name));
      return sha;
    },
    addCommit: (branch) => commit(branch, fileOf(`${branch}/more`)),
    makeConflict: async (_pr, branches) => {
      const path = fileOf(`${branches.base}/shared`);
      await commit(branches.base, path, "An invented line of the base.");
      return commit(branches.head, path, "An invented line of the change.");
    },
    authorOf: async (sha) => {
      const found = await api.json({ method: "GET", path: `${base}/commits/${sha}`, repo });
      const id = optInt(found, "author.id", WHAT);
      return id === undefined ? null : String(id);
    },
    passCheck: async (sha) => {
      const body = {
        state: "success",
        context: RULES_CHECK,
        description: "Made by the live check",
      };
      await write("POST", `/statuses/${sha}`, body);
    },
    prepareFile: async (branch, from, path, line) => {
      await write("POST", "/git/refs", { ref: `refs/heads/${branch}`, sha: from });
      const sha = await commit(branch, path, line, (await blobOf(branch, path)) ?? undefined);
      added.set(sha, path);
      return sha;
    },
    branches: async () => {
      const listed = await api.paginate({ method: "GET", path: `${base}/branches`, repo });
      return listed.map((branch) => ({
        name: reqString(branch, "name", WHAT),
        tip: reqString(branch, "commit.sha", WHAT),
      }));
    },
    openThread: async (pr, head) => {
      await write("POST", `/pulls/${String(pr.number)}/comments`, {
        body: "An invented remark of the live check.",
        commit_id: head,
        path: added.get(head),
        ...{ line: 1, side: "RIGHT" },
      });
    },
  };
}

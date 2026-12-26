import { isHostError } from "../types.js";
import type { CheckRun, Checks, Identity, RepoMeta, WebTarget } from "../types.js";
import { isFullCommitId } from "../../util/commitId.js";
import { bitbucketGitCredentials } from "./auth.js";
import type { BitbucketCredentials } from "./auth.js";
import type { BitbucketClient } from "./client.js";
import { commitId, encodeBranch, parseBitbucketSlug, repoPath } from "./config.js";
import { accountIdOf, asString, bareUuid, digString, needRecord, needString } from "./wire.js";
import { toActor, toCheckRun, unexpected } from "./wire.js";
import type { Wire } from "./wire.js";

/** The read half of {@link RepoMeta}: everything but `deleteBranch`. */
export type RepoReads = Omit<RepoMeta, "deleteBranch"> & Required<Pick<RepoMeta, "stableId">>;

function stamp(raw: Wire): number {
  const at = Date.parse(asString(raw["updated_on"]) ?? asString(raw["created_on"]) ?? "");
  return Number.isNaN(at) ? 0 : at;
}

/**
 * Build statuses at a commit, as checks. Bitbucket keeps one status per `key`
 * per commit, so the list is already "latest per name"; should a key appear
 * twice, the most recently updated one wins.
 */
export function createChecks(client: BitbucketClient): Checks {
  return {
    async atCommit(repo, sha): Promise<CheckRun[]> {
      const path = `${repoPath(client.options, repo)}/commit/${commitId(sha)}/statuses?pagelen=50`;
      const latest = new Map<string, Wire>();
      for (const raw of await client.list(path, repo)) {
        const key = needString(raw["key"], "commitstatus.key");
        const seen = latest.get(key);
        if (seen === undefined || stamp(raw) >= stamp(seen)) latest.set(key, raw);
      }
      return [...latest.values()].map(toCheckRun);
    },
  };
}

/** Repository facts and URL building. */
export function createRepoReads(client: BitbucketClient): RepoReads {
  const { options } = client;
  const web = (slug: string): string => {
    const { workspace, repo } = parseBitbucketSlug(slug);
    return `${options.webBase}/${encodeURIComponent(workspace)}/${encodeURIComponent(repo)}`;
  };
  return {
    /** The repository's UUID in lower case without braces, the one spelling {@link accountIdOf} gives a UUID. */
    async stableId(repo) {
      const body = await client.getObject(repoPath(options, repo), repo);
      const id = accountIdOf(asString(body["uuid"]));
      if (id === undefined) throw unexpected("repository.uuid is not a UUID");
      return id;
    },
    async defaultBranch(repo) {
      const body = await client.getObject(repoPath(options, repo), repo);
      return needString(digString(body, "mainbranch", "name"), "repository.mainbranch.name");
    },
    async branchHead(repo, branch) {
      const path = `${repoPath(options, repo)}/refs/branches/${encodeBranch(branch)}`;
      try {
        const body = await client.getObject(path, repo);
        const hash = (digString(body, "target", "hash") ?? "").toLowerCase();
        if (!isFullCommitId(hash)) throw unexpected("branch.target.hash is not a full id");
        return hash;
      } catch (err) {
        if (isHostError(err, "not_found")) return null;
        throw err;
      }
    },
    cloneUrl(repo) {
      repoPath(options, repo);
      return `${web(repo.slug)}.git`;
    },
    // Bitbucket Cloud documents no fetchable pull request ref; the head branch is fetched instead.
    prHeadRefspec() {
      return null;
    },
    webUrl(target: WebTarget) {
      const base = web(target.repo.slug);
      switch (target.kind) {
        case "pr":
          return `${base}/pull-requests/${String(target.number)}`;
        case "issue":
          return `${base}/issues/${String(target.number)}`;
        case "commit":
          return `${base}/commits/${commitId(target.sha)}`;
        case "repo":
          return base;
      }
    },
  };
}

/**
 * Who the bot is. An access token cannot read the current-user endpoint, so
 * the bot's UUID normally comes from configuration; with a user API token it
 * is read once and remembered. Until the bot's UUID is known `isSelf` answers
 * false for everyone, which errs towards treating a comment as someone else's.
 *
 * `isBotAccount` compares account ids: an account that carries an id is the
 * bot exactly when that id is the bot's. Only an account without an id is
 * compared by login (which on this forge is the UUID as well).
 */
export function createIdentity(
  client: BitbucketClient,
  credentials: BitbucketCredentials,
): Identity {
  let selfUuid = client.options.botUuid === null ? null : bareUuid(client.options.botUuid);
  const isSelf = (login: string): boolean => selfUuid !== null && bareUuid(login) === selfUuid;
  return {
    async whoami(as = "bot") {
      if (as === "bot" && client.options.botUuid !== null) {
        const id = accountIdOf(client.options.botUuid);
        return { login: client.options.botUuid, ...(id === undefined ? {} : { id }) };
      }
      const response = await client.transport.request({
        method: "GET",
        path: "/user",
        identity: as,
        headers: { accept: "application/json" },
      });
      const actor = toActor(needRecord(response.json, "current user"), "current user");
      if (as === "bot") selfUuid = bareUuid(actor.login);
      return actor;
    },
    isSelf,
    isBotAccount(actor) {
      if (actor.isBot === true) return true;
      return actor.id === undefined
        ? isSelf(actor.login)
        : selfUuid !== null && actor.id === selfUuid;
    },
    gitCredentials(_repo, as = "bot") {
      try {
        return Promise.resolve(bitbucketGitCredentials(credentials, as));
      } catch (err) {
        return Promise.reject(err instanceof Error ? err : new Error("bitbucket: no credential"));
      }
    },
    // One token kind: the same token, marked for pushing. The write guard withholds it outside live.
    pushCredentials(_repo, as = "bot") {
      try {
        return Promise.resolve({ ...bitbucketGitCredentials(credentials, as), use: "push" });
      } catch (err) {
        return Promise.reject(err instanceof Error ? err : new Error("bitbucket: no credential"));
      }
    },
    // Bitbucket reports a limit and a near-limit flag, never a remaining count or a reset time.
    rateBudget() {
      return Promise.resolve([]);
    },
  };
}

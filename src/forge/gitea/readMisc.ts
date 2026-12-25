import { HostError, isHostError } from "../types.js";
import type { Actor, CheckRun, Checks, Comment, Comments, ForgeIdentity } from "../types.js";
import type { Identity, Labels, PrRef, RateBudget, RepoMeta, RepoRef } from "../types.js";
import type { Sha, Target, WebTarget } from "../types.js";
import { API_PREFIX, assertOwnRepo, encodeRef, repoPath, splitSlug } from "./context.js";
import { withQuery } from "./context.js";
import type { GiteaContext } from "./context.js";
import { toActor, toCheckRun, toComment } from "./mappers.js";
import { listAll } from "./paginate.js";
import { asWire, child, int, optSha, sha, str } from "./wire.js";

/** The read half of {@link Comments}. */
export type CommentReads = Pick<Comments, "list" | "get">;
/** The read half of {@link Labels}. */
export type LabelReads = Pick<Labels, "list">;
/** {@link RepoMeta} without the one write it contains. */
export type RepoReads = Omit<RepoMeta, "deleteBranch"> & Required<Pick<RepoMeta, "stableId">>;
/** {@link Identity} without credential hand-out. */
export type IdentityReads = Omit<Identity, "gitCredentials" | "pushCredentials">;

/**
 * Path of the issue-shaped resource behind a target. Pull requests and issues
 * share one number space here, and comments and labels of both live under
 * `/issues/{index}`.
 */
export function issuePath(target: Target | PrRef, suffix = ""): string {
  return repoPath(target.repo, `/issues/${String(target.number)}${suffix}`);
}

function byCreation(a: Comment, b: Comment): number {
  const delta = Date.parse(a.createdAt) - Date.parse(b.createdAt);
  return Number.isNaN(delta) || delta === 0 ? Number(a.id) - Number(b.id) : delta;
}

/** Conversation comment reads. */
export function createCommentReads(context: GiteaContext): CommentReads {
  return {
    async list(target: Target, options?: { since?: string }): Promise<Comment[]> {
      assertOwnRepo(context, target.repo);
      const raw = await listAll(context, issuePath(target, "/comments"), {
        repo: target.repo,
        paged: false,
        query: { since: options?.since },
      });
      return raw.map(toComment).sort(byCreation);
    },

    async get(repo: RepoRef, commentId: string): Promise<Comment | null> {
      assertOwnRepo(context, repo);
      if (!/^[1-9][0-9]*$/u.test(commentId)) return null;
      try {
        const response = await context.transport.request({
          method: "GET",
          path: repoPath(repo, `/issues/comments/${commentId}`),
          repo,
        });
        // 204 is the documented answer for a comment that is gone.
        return response.status === 204 ? null : toComment(response.json);
      } catch (err) {
        if (isHostError(err, "not_found")) return null;
        throw err;
      }
    },
  };
}

/** Label reads. Always fresh: label consent depends on it. */
export function createLabelReads(context: GiteaContext): LabelReads {
  return {
    async list(target: Target): Promise<string[]> {
      assertOwnRepo(context, target.repo);
      const raw = await listAll(context, issuePath(target, "/labels"), {
        repo: target.repo,
        paged: false,
      });
      return raw.map((label) => str(asWire(label, "label"), "name", "label"));
    },
  };
}

/**
 * Check reads, built from commit statuses. A context reported several times
 * by one producer keeps only its newest status, so a superseded failure does
 * not block and a superseded success does not pass.
 *
 * A `CommitStatus` does not name its commit, and the route takes a "branch,
 * tag or commit" reference. So the commit every result is stamped with is
 * the `sha` the forge reports in the combined status for the same
 * reference: what the forge resolved, not what was asked. When that answer
 * carries no commit id the results carry none and are never current.
 */
export function createCheckReads(context: GiteaContext): Checks {
  return {
    async atCommit(repo: RepoRef, commit: Sha): Promise<CheckRun[]> {
      assertOwnRepo(context, repo);
      const base = repoPath(repo, `/commits/${encodeURIComponent(sha(commit, "commit"))}`);
      const raw = await listAll(context, `${base}/statuses`, { repo });
      if (raw.length === 0) return [];
      const combined = await context.transport.request({
        method: "GET",
        path: withQuery(`${base}/status`, { page: 1, limit: 1 }),
        repo,
      });
      const resolved = optSha(asWire(combined.json, "combined status")["sha"]);
      const newest = new Map<string, ReturnType<typeof toCheckRun>>();
      for (const item of raw) {
        const status = toCheckRun(item, context.instance, resolved);
        const key = JSON.stringify([status.run.sourceId ?? null, status.run.name]);
        const seen = newest.get(key);
        if (seen === undefined || status.id > seen.id) newest.set(key, status);
      }
      return [...newest.values()]
        .map((status) => status.run)
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    },
  };
}

/** Repository facts and URL building. URLs are built from the configured base, never from a response. */
export function createRepoReads(context: GiteaContext): RepoReads {
  const web = (repo: RepoRef): string => {
    const { owner, name } = splitSlug(repo.slug);
    return `${context.instance}/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
  };
  const repository = async (repo: RepoRef) => {
    assertOwnRepo(context, repo);
    const response = await context.transport.request({ method: "GET", path: repoPath(repo), repo });
    return asWire(response.json, "repository");
  };
  return {
    async stableId(repo: RepoRef): Promise<string> {
      return String(int(await repository(repo), "id", "repository"));
    },

    async defaultBranch(repo: RepoRef): Promise<string> {
      const branch = str(await repository(repo), "default_branch", "repository");
      if (branch === "") throw new HostError("validation", "the repository has no default branch");
      return branch;
    },

    async branchHead(repo: RepoRef, branch: string): Promise<Sha | null> {
      assertOwnRepo(context, repo);
      try {
        const response = await context.transport.request({
          method: "GET",
          path: repoPath(repo, `/branches/${encodeRef(branch)}`),
          repo,
        });
        const wire = asWire(response.json, "branch");
        return sha(child(wire, "commit", "branch")["id"], "branch head");
      } catch (err) {
        if (isHostError(err, "not_found")) return null;
        throw err;
      }
    },

    cloneUrl: (repo: RepoRef): string => `${web(repo)}.git`,

    prHeadRefspec: (pr: PrRef): string | null => `refs/pull/${String(pr.number)}/head`,

    webUrl(target: WebTarget): string {
      const root = web(target.repo);
      if (target.kind === "pr") return `${root}/pulls/${String(target.number)}`;
      if (target.kind === "issue") return `${root}/issues/${String(target.number)}`;
      if (target.kind === "commit") return `${root}/commit/${encodeURIComponent(target.sha)}`;
      return root;
    },
  };
}

/**
 * Identity reads. `isSelf` compares against the configured bot login without
 * regard to case, which is how these forges treat login names.
 *
 * `isBotAccount` compares account ids once the bot's id is known (`whoami`
 * for the bot teaches it): an account that carries an id is then the bot
 * exactly when that id is the bot's, so an account that later takes over the
 * bot's old login is not mistaken for it. Before the id is known, or for an
 * account without an id, the login is compared.
 */
export function createIdentityReads(context: GiteaContext): IdentityReads {
  const self = context.botLogin.toLowerCase();
  const isSelf = (login: string): boolean => login.toLowerCase() === self;
  let selfId: string | undefined;
  return {
    async whoami(as?: ForgeIdentity): Promise<Actor> {
      const response = await context.transport.request({
        method: "GET",
        path: `${API_PREFIX}/user`,
        ...(as === undefined ? {} : { identity: as }),
      });
      const actor = toActor(response.json, "authenticated user");
      if ((as === undefined || as === "bot") && isSelf(actor.login)) selfId = actor.id;
      return actor;
    },
    isSelf,
    isBotAccount: (actor: Actor): boolean => {
      if (actor.isBot === true) return true;
      if (selfId === undefined || actor.id === undefined) return isSelf(actor.login);
      return actor.id === selfId;
    },
    // Neither product documents a request quota or quota headers.
    rateBudget: (): Promise<RateBudget[]> => Promise.resolve([]),
  };
}

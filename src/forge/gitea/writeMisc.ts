import { HostError, isHostError } from "../types.js";
import type { Comment, Comments, ForgeIdentity, GitCredentials, Labels } from "../types.js";
import type { PrRef, RepoRef, ReviewThreads, Reviews, Sha, Target } from "../types.js";
import { API_PREFIX, assertOwnRepo, encodeRef, repoPath } from "./context.js";
import type { GiteaContext } from "./context.js";
import { toActor, toComment, toPullRequest } from "./mappers.js";
import { listAll } from "./paginate.js";
import { issuePath } from "./readMisc.js";
import { fetchPull, pullPath } from "./readPulls.js";
import { stillAt } from "../branchTip.js";
import { asWire, optInt, sha, str } from "./wire.js";

/** The write half of {@link Comments}. */
export type CommentWrites = Pick<Comments, "post">;
/** The write half of {@link Labels}. */
export type LabelWrites = Pick<Labels, "add" | "remove" | "ensure">;
/** The write half of {@link Reviews}. */
export type ReviewWrites = Required<Pick<Reviews, "approve" | "requestReview">>;
/** The write half of {@link ReviewThreads}. */
export type ThreadWrites = Required<Pick<ReviewThreads, "reply" | "setResolved">>;

/** A commit status Hail publishes about its own work. */
export interface OwnStatus {
  /** The status name shown on the commit, such as `hail/review`. */
  readonly context: string;
  readonly state: "pending" | "success" | "failure" | "error";
  readonly description?: string;
  readonly targetUrl?: string;
}

/**
 * Publishing commit statuses. Not part of the forge contract yet; offered by
 * this adapter so branch protection can require Hail's own status.
 */
export interface StatusWrites {
  publish(repo: RepoRef, commit: Sha, status: OwnStatus): Promise<void>;
}

function identityOf(as: ForgeIdentity | undefined): { identity?: ForgeIdentity } {
  return as === undefined ? {} : { identity: as };
}

/** A numeric id from an opaque string, or a `validation` error: ids go into URLs. */
function numericId(id: string, what: string): string {
  if (!/^[1-9][0-9]*$/u.test(id)) throw new HostError("validation", `${what} is not an id`);
  return id;
}

interface WireLabel {
  readonly id: number | undefined;
  readonly name: string;
}

function toLabel(value: unknown): WireLabel {
  const wire = asWire(value, "label");
  return { id: optInt(wire, "id"), name: str(wire, "name", "label") };
}

/** Conversation comment writes. The body has already passed the outbound guard. */
export function createCommentWrites(context: GiteaContext): CommentWrites {
  return {
    async post(target: Target, body: string, options?: { as?: ForgeIdentity }): Promise<Comment> {
      assertOwnRepo(context, target.repo);
      const response = await context.transport.request({
        method: "POST",
        path: issuePath(target, "/comments"),
        body: { body },
        repo: target.repo,
        ...identityOf(options?.as),
      });
      return toComment(response.json);
    },
  };
}

/**
 * Label writes. Each reads the current labels first and sends only the
 * difference, so adding a present label or removing an absent one sends
 * nothing at all.
 */
export function createLabelWrites(context: GiteaContext): LabelWrites {
  const current = async (target: Target): Promise<WireLabel[]> => {
    assertOwnRepo(context, target.repo);
    const raw = await listAll(context, issuePath(target, "/labels"), {
      repo: target.repo,
      paged: false,
    });
    return raw.map(toLabel);
  };
  const repoLabels = async (repo: RepoRef): Promise<WireLabel[]> =>
    (await listAll(context, repoPath(repo, "/labels"), { repo })).map(toLabel);

  return {
    async add(target: Target, labels: readonly string[]): Promise<void> {
      const present = new Set((await current(target)).map((label) => label.name));
      const missing = [...new Set(labels)].filter((name) => !present.has(name));
      if (missing.length === 0) return;
      await context.transport.request({
        method: "POST",
        path: issuePath(target, "/labels"),
        // Both references accept label names here.
        body: { labels: missing },
        repo: target.repo,
      });
    },

    async remove(target: Target, labels: readonly string[]): Promise<void> {
      const wanted = new Set(labels);
      for (const label of await current(target)) {
        if (!wanted.has(label.name)) continue;
        if (label.id === undefined) throw new HostError("validation", "a label has no id");
        try {
          // By id: the one form of this route both references document.
          await context.transport.request({
            method: "DELETE",
            path: issuePath(target, `/labels/${String(label.id)}`),
            repo: target.repo,
          });
        } catch (err) {
          // Removed by someone else in between: the wanted state holds.
          if (!isHostError(err, "not_found")) throw err;
        }
      }
    },

    async ensure(
      repo: RepoRef,
      label: { name: string; color: string; description?: string },
    ): Promise<"exists" | "created"> {
      assertOwnRepo(context, repo);
      const has = async (): Promise<boolean> =>
        (await repoLabels(repo)).some((existing) => existing.name === label.name);
      if (await has()) return "exists";
      try {
        await context.transport.request({
          method: "POST",
          path: repoPath(repo, "/labels"),
          body: {
            name: label.name,
            color: label.color.startsWith("#") ? label.color : `#${label.color}`,
            ...(label.description === undefined ? {} : { description: label.description }),
          },
          repo,
        });
        return "created";
      } catch (err) {
        // Lost a race with another creator: settle by reading.
        if ((isHostError(err, "conflict") || isHostError(err, "validation")) && (await has())) {
          return "exists";
        }
        throw err;
      }
    },
  };
}

/** Review writes. */
export function createReviewWrites(context: GiteaContext): ReviewWrites {
  return {
    /**
     * Approves at one commit. The head is always re-read first: with
     * `expectedHead` a different head refuses the approval, and without it
     * the approval still names the commit that was current, so it binds to
     * something.
     */
    async approve(pr: PrRef, body: string, options?: { expectedHead?: Sha }): Promise<void> {
      const pull = toPullRequest(await fetchPull(context, pr), pr.repo);
      if (options?.expectedHead !== undefined) {
        if (pull.headSha !== sha(options.expectedHead, "expectedHead")) {
          throw new HostError("head_moved", "the pull request head is not the expected commit");
        }
      }
      await context.transport.request({
        method: "POST",
        path: pullPath(pr, "/reviews"),
        body: { event: "APPROVED", body, commit_id: pull.headSha },
        repo: pr.repo,
      });
    },

    async requestReview(
      pr: PrRef,
      logins: readonly string[],
      options?: { as?: ForgeIdentity },
    ): Promise<void> {
      assertOwnRepo(context, pr.repo);
      if (logins.length === 0) return;
      await context.transport.request({
        method: "POST",
        path: pullPath(pr, "/requested_reviewers"),
        body: { reviewers: [...logins] },
        repo: pr.repo,
        ...identityOf(options?.as),
      });
    },
  };
}

/** Review thread writes. A thread id is the id of the thread's first comment. */
export function createThreadWrites(context: GiteaContext): ThreadWrites {
  return {
    async reply(pr: PrRef, threadId: string, body: string): Promise<void> {
      assertOwnRepo(context, pr.repo);
      await context.transport.request({
        method: "POST",
        path: pullPath(pr, `/comments/${numericId(threadId, "thread id")}/replies`),
        body: { body },
        repo: pr.repo,
      });
    },

    async setResolved(pr: PrRef, threadId: string, resolved: boolean): Promise<void> {
      assertOwnRepo(context, pr.repo);
      const action = resolved ? "resolve" : "unresolve";
      await context.transport.request({
        method: "POST",
        path: repoPath(pr.repo, `/pulls/comments/${numericId(threadId, "thread id")}/${action}`),
        repo: pr.repo,
      });
    },
  };
}

/** Deletes a branch whose `tip` is still `expectedHead`. A branch that is already gone is the wanted state, not an error. */
export async function deleteBranch(
  context: GiteaContext,
  repo: RepoRef,
  branch: string,
  tip: () => Promise<Sha | null>,
  expectedHead: Sha,
): Promise<void> {
  assertOwnRepo(context, repo);
  if (branch.trim() === "") throw new HostError("validation", "no branch name");
  if (!(await stillAt(tip, expectedHead))) return;
  try {
    await context.transport.request({
      method: "DELETE",
      path: repoPath(repo, `/branches/${encodeRef(branch)}`),
      repo,
    });
  } catch (err) {
    if (!isHostError(err, "not_found")) throw err;
  }
}

/**
 * Credentials for host-side `git` over HTTPS: the account's login and its
 * access token, which both products accept as HTTP basic. Used by the host
 * only and handed to `git` through its environment; never placed in a URL
 * and never given to an agent. The tokens are long-lived, so there is no
 * expiry to report.
 */
export async function gitCredentials(
  context: GiteaContext,
  repo: RepoRef,
  as: ForgeIdentity = "bot",
): Promise<GitCredentials> {
  assertOwnRepo(context, repo);
  const token = await context.tokens.token({ repo, identity: as });
  if (as === "bot") return { username: context.botLogin, password: token.value };
  const response = await context.transport.request({
    method: "GET",
    path: `${API_PREFIX}/user`,
    identity: as,
  });
  return { username: toActor(response.json, "authenticated user").login, password: token.value };
}

/** Commit status publishing. Posting the same status twice only repeats it; the newest per context is what readers see. */
export function createStatusWrites(context: GiteaContext): StatusWrites {
  return {
    async publish(repo: RepoRef, commit: Sha, status: OwnStatus): Promise<void> {
      assertOwnRepo(context, repo);
      if (status.context.trim() === "") throw new HostError("validation", "no status context");
      await context.transport.request({
        method: "POST",
        path: repoPath(repo, `/statuses/${sha(commit, "commit")}`),
        body: {
          context: status.context,
          state: status.state,
          ...(status.description === undefined ? {} : { description: status.description }),
          ...(status.targetUrl === undefined ? {} : { target_url: status.targetUrl }),
        },
        repo,
      });
    },
  };
}

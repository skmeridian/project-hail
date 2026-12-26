import { HostError, isHostError } from "../types.js";
import type { Comment, Comments, ForgeIdentity, Identity, PrRef, PullRequest } from "../types.js";
import type { PullRequests, RepoMeta, RepoRef, ReviewThreads, Reviews, Sha } from "../types.js";
import { isFullCommitId } from "../../util/commitId.js";
import type { BitbucketClient } from "./client.js";
import { commitId, encodeBranch, numericId, prPath, repoPath } from "./config.js";
import { prOf } from "./discussion.js";
import { mergePullRequest } from "./merge.js";
import { stillAt } from "../branchTip.js";
import { participantsOf, toPullRequest } from "./pulls.js";
import { asRecord, asString, bareUuid, dig, digString, needRecord, needString } from "./wire.js";
import { toComment, toPrState } from "./wire.js";
import type { Wire } from "./wire.js";

/** The write half of {@link PullRequests}. */
export type PullRequestWrites = Pick<PullRequests, "create" | "update" | "setDraft" | "merge">;

/** Review writes, with the two Bitbucket positions the common contract has no call for. */
export interface BitbucketReviewWrites extends Required<
  Pick<Reviews, "approve" | "requestReview">
> {
  /** Marks the pull request "changes requested" as the bot, only if the head is still `expectedHead`. */
  requestChanges(pr: PrRef, options?: { expectedHead?: Sha }): Promise<void>;
  /** Withdraws the bot's change request. Withdrawing one that is not there is not an error. */
  withdrawChangeRequest(pr: PrRef): Promise<void>;
}

/** Thread writes, plus opening an inline comment thread, which the common contract has no call for. */
export interface BitbucketThreadWrites extends Required<
  Pick<ReviewThreads, "reply" | "setResolved">
> {
  /** Opens a thread on a line of the new version of a file and returns the thread id. */
  open(pr: PrRef, at: { path: string; line: number }, body: string): Promise<string>;
}

/** A build status Hail publishes about its own work. */
export interface BitbucketStatus {
  /** Stable identifier, for example `hail/gate`. Publishing the same key again replaces the earlier status. */
  readonly key: string;
  readonly state: "INPROGRESS" | "SUCCESSFUL" | "FAILED" | "STOPPED";
  readonly url: string;
  readonly description?: string;
  /** The pull request's source branch; Bitbucket needs it to show the status on the pull request. */
  readonly refname?: string;
}

function content(body: string): { raw: string } {
  return { raw: body };
}

/** Pull request writes. Each re-reads what it depends on immediately before acting. */
export function createPullRequestWrites(client: BitbucketClient): PullRequestWrites {
  const { options } = client;
  const current = (pr: PrRef): Promise<Wire> => client.getObject(prPath(options, pr), pr.repo);
  // The title travels with every update: Bitbucket documents it as a required field of the object.
  const put = async (pr: PrRef, change: Record<string, unknown>): Promise<void> => {
    const before = await current(pr);
    if (toPrState(before["state"]) !== "open") {
      throw new HostError("validation", "bitbucket: only an open pull request can be changed");
    }
    const title = needString(before["title"], "pullrequest.title");
    await client.send({
      method: "PUT",
      path: prPath(options, pr),
      repo: pr.repo,
      body: { title, ...change },
    });
  };
  return {
    async create(repo, input): Promise<PullRequest> {
      const response = await client.send({
        method: "POST",
        path: `${repoPath(options, repo)}/pullrequests`,
        repo,
        body: {
          title: input.title,
          description: input.body,
          source: { branch: { name: input.head } },
          destination: { branch: { name: input.base } },
          ...(input.draft === undefined ? {} : { draft: input.draft }),
        },
      });
      return toPullRequest(client, repo, needRecord(response.json, "created pull request"));
    },
    update(pr, patch) {
      return put(pr, {
        ...(patch.title === undefined ? {} : { title: patch.title }),
        ...(patch.body === undefined ? {} : { description: patch.body }),
        ...(patch.baseBranch === undefined
          ? {}
          : { destination: { branch: { name: patch.baseBranch } } }),
      });
    },
    setDraft(pr, draft) {
      return put(pr, { draft });
    },
    merge(pr, mergeOptions) {
      return mergePullRequest(client, pr, mergeOptions);
    },
  };
}

/** Posts a pull request comment and returns it. The caller has already passed the body through the outbound guard. */
async function postComment(
  client: BitbucketClient,
  pr: PrRef,
  body: Record<string, unknown>,
  identity?: ForgeIdentity,
): Promise<Comment> {
  const response = await client.send({
    method: "POST",
    path: `${prPath(client.options, pr)}/comments`,
    repo: pr.repo,
    body,
    ...(identity === undefined ? {} : { identity }),
  });
  return toComment(needRecord(response.json, "created comment"));
}

/** Conversation comment writes. */
export function createCommentWrites(client: BitbucketClient): Pick<Comments, "post"> {
  return {
    // `async` so a refused target rejects the promise instead of throwing at the call site.
    async post(target, body, options = {}) {
      return postComment(client, prOf(target), { content: content(body) }, options.as);
    },
  };
}

/** Inline thread writes. Resolution is check-then-act, so resolving twice is harmless. */
export function createThreadWrites(client: BitbucketClient): BitbucketThreadWrites {
  const commentPath = (pr: PrRef, id: string): string =>
    `${prPath(client.options, pr)}/comments/${numericId(id, "thread")}`;
  return {
    async reply(pr, threadId, body) {
      const parent = { id: Number(numericId(threadId, "thread")) };
      await postComment(client, pr, { content: content(body), parent });
    },
    async setResolved(pr, threadId, resolved) {
      const path = commentPath(pr, threadId);
      const comment = await client.getObject(path, pr.repo);
      if ((asRecord(comment["resolution"]) !== null) === resolved) return;
      try {
        await client.send({
          method: resolved ? "POST" : "DELETE",
          path: `${path}/resolve`,
          repo: pr.repo,
        });
      } catch (err) {
        // Someone resolved it between the read and the write: the wanted state holds.
        if (resolved && isHostError(err) && err.status === 409) return;
        throw err;
      }
    },
    async open(pr, at, body) {
      if (!Number.isSafeInteger(at.line) || at.line < 1 || at.path === "") {
        throw new HostError("validation", "bitbucket: an inline comment needs a path and a line");
      }
      const inline = { path: at.path, to: at.line };
      return (await postComment(client, pr, { content: content(body), inline })).id;
    },
  };
}

/**
 * Review writes. Bitbucket's approve and request-changes calls name no commit
 * and take no text, so the head is checked here immediately before the call
 * and an approval body is posted as a comment.
 */
export function createReviewWrites(
  client: BitbucketClient,
  identity: Identity,
): BitbucketReviewWrites {
  const { options } = client;
  const read = (pr: PrRef): Promise<Wire> => client.getObject(prPath(options, pr), pr.repo);

  /** Reads the pull request, enforces the head, and says whether the bot already holds `position`. */
  const holds = async (pr: PrRef, position: string, expectedHead?: Sha): Promise<boolean> => {
    const raw = await read(pr);
    if (toPrState(raw["state"]) !== "open") {
      throw new HostError("validation", "bitbucket: the pull request is not open");
    }
    if (expectedHead !== undefined) {
      const head = await client.fullSha(
        digString(raw, "source", "repository", "full_name") ?? pr.repo.slug,
        needString(dig(raw, "source", "commit", "hash"), "pullrequest.source.commit.hash"),
        pr.repo.forgeId,
      );
      if (head !== commitId(expectedHead)) {
        throw new HostError("head_moved", "bitbucket: the head is no longer the reviewed commit");
      }
    }
    const self = bareUuid((await identity.whoami()).login);
    return participantsOf(raw).some(
      (participant) =>
        participant["state"] === position &&
        bareUuid(digString(participant, "user", "uuid") ?? "") === self,
    );
  };
  const act = (pr: PrRef, method: "POST" | "DELETE", action: string): Promise<unknown> =>
    client.send({ method, path: `${prPath(options, pr)}/${action}`, repo: pr.repo });

  return {
    async approve(pr, body, approveOptions) {
      // Already approved: a repeated job must not approve or comment again.
      if (await holds(pr, "approved", approveOptions.expectedHead)) return;
      await act(pr, "POST", "approve");
      if (body.trim() !== "") await postComment(client, pr, { content: content(body) });
    },
    async requestChanges(pr, changeOptions = {}) {
      if (await holds(pr, "changes_requested", changeOptions.expectedHead)) return;
      await act(pr, "POST", "request-changes");
    },
    async withdrawChangeRequest(pr) {
      if (!(await holds(pr, "changes_requested"))) return;
      await act(pr, "DELETE", "request-changes");
    },
    async requestReview(pr, logins, reviewOptions = {}) {
      const raw = await read(pr);
      const listed = Array.isArray(raw["reviewers"]) ? raw["reviewers"] : null;
      if (listed === null) {
        throw new HostError("validation", "bitbucket: pull request has no reviewers list");
      }
      // The update replaces the whole list, so the current reviewers are sent back with the new ones.
      const uuids = listed.map((entry) => needString(dig(entry, "uuid"), "reviewer.uuid"));
      const known = new Set(uuids.map(bareUuid));
      const added = logins.filter((login) => !known.has(bareUuid(login)));
      if (added.length === 0) return;
      await client.send({
        method: "PUT",
        path: prPath(options, pr),
        repo: pr.repo,
        body: {
          title: needString(raw["title"], "pullrequest.title"),
          reviewers: [...uuids, ...added].map((uuid) => ({ uuid })),
        },
        ...(reviewOptions.as === undefined ? {} : { identity: reviewOptions.as }),
      });
    },
  };
}

/** Deletes a branch that is still at the expected commit. A branch that is already gone is the wanted state, not an error. */
export function createBranchDelete(
  client: BitbucketClient,
  reads: Pick<RepoMeta, "branchHead">,
): Pick<RepoMeta, "deleteBranch"> {
  return {
    async deleteBranch(repo, branch, expectedHead) {
      if (!(await stillAt(() => reads.branchHead(repo, branch), expectedHead))) return;
      const path = `${repoPath(client.options, repo)}/refs/branches/${encodeBranch(branch)}`;
      try {
        await client.send({ method: "DELETE", path, repo });
      } catch (err) {
        if (isHostError(err, "not_found")) return;
        throw err;
      }
    },
  };
}

/**
 * Publishes a build status at a commit so a branch restriction can require
 * Hail and people can see its state. Bitbucket overwrites an existing status
 * with the same key, which makes a repeated publish harmless.
 */
export async function publishStatus(
  client: BitbucketClient,
  repo: RepoRef,
  sha: Sha,
  status: BitbucketStatus,
): Promise<void> {
  const full = commitId(sha);
  if (!isFullCommitId(full) || status.key === "" || !/^https:\/\//u.test(status.url)) {
    throw new HostError("validation", "bitbucket: a status needs a full commit, a key and a URL");
  }
  await client.send({
    method: "POST",
    path: `${repoPath(client.options, repo)}/commit/${full}/statuses/build`,
    repo,
    body: {
      key: status.key,
      state: status.state,
      url: status.url,
      ...(status.description === undefined ? {} : { description: status.description }),
      ...(asString(status.refname) === null ? {} : { refname: status.refname }),
    },
  });
}

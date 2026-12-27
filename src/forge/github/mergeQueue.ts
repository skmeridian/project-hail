import { HostError, isHostError } from "../types.js";
import type { MergeQueue, MergeQueueEntry, PrRef, QueueRemoval } from "../types.js";
import type { QueueLine, QueueRemovalReason, QueuedOther, RepoRef, Sha } from "../types.js";
import { ownerAndName, repoPath } from "./api.js";
import type { GitHubApi } from "./api.js";
import { at, isRecord, optSha, optString, reqArray, reqInt, reqSha, reqString } from "./json.js";
import { withoutUndefined } from "./json.js";
import { ACTOR_FIELDS, graphqlActor } from "./map.js";
import type { WritePacer } from "./pacing.js";
import { pullNode, pullVariables } from "./pulls.js";
import { isFullCommitId } from "../../util/commitId.js";
import { ownValue } from "../../util/ownValue.js";

const WHAT = "GitHub response";

const ENABLED_QUERY = `query($owner: String!, $name: String!, $branch: String!) {
  repository(owner: $owner, name: $name) { mergeQueue(branch: $branch) { id } }
}`;

const ENTRY_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      id headRefOid
      mergeQueueEntry { id state enqueuedAt enqueuer { ${ACTOR_FIELDS} } }
    }
  }
}`;

const ENQUEUE = `mutation($id: ID!, $head: GitObjectID!) {
  enqueuePullRequest(input: { pullRequestId: $id, expectedHeadOid: $head }) {
    mergeQueueEntry { state }
  }
}`;

const DEQUEUE = `mutation($id: ID!) {
  dequeuePullRequest(input: { id: $id }) { mergeQueueEntry { state } }
}`;

const REMOVED_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      timelineItems(last: 1, itemTypes: [REMOVED_FROM_MERGE_QUEUE_EVENT]) {
        nodes { ... on RemovedFromMergeQueueEvent { createdAt reason beforeCommit { oid } } }
      }
    }
  }
}`;

const LINE_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      headRefOid
      mergeQueueEntry {
        id position headCommit { oid }
        mergeQueue {
          entries(first: 100) {
            pageInfo { hasNextPage }
            nodes { id position headCommit { oid } pullRequest { number headRefOid } }
          }
        }
      }
    }
  }
}`;

/**
 * Reads the answer of {@link LINE_QUERY}. Pure.
 *
 * Invariant: `complete` only when GitHub says that there is no further page,
 * every entry has its place and its pull request, and the entry itself is in
 * the list. The next page is not read: it would be another moment.
 */
function lineOf(pr: PrRef, pull: Record<string, unknown>): QueueLine | null {
  const entry = pull["mergeQueueEntry"];
  if (!isRecord(entry)) return null;
  const id = reqString(entry, "id", WHAT);
  const position = reqInt(entry, "position", WHAT);
  const ahead: QueuedOther[] = [];
  const behind: QueuedOther[] = [];
  let complete = at(entry, "mergeQueue.entries.pageInfo.hasNextPage") === false;
  let listed = false;
  for (const node of reqArray(entry, "mergeQueue.entries.nodes", WHAT)) {
    if (!isRecord(node) || !isRecord(node["pullRequest"])) {
      complete = false;
      continue;
    }
    if (node["id"] === id) {
      listed = true;
      continue;
    }
    const number = reqInt(node, "pullRequest.number", WHAT);
    const headSha = reqSha(node, "pullRequest.headRefOid", WHAT);
    const commit = optSha(node, "headCommit.oid", WHAT) ?? null;
    const other = { pr: { repo: pr.repo, number }, headSha, commit };
    (reqInt(node, "position", WHAT) > position ? behind : ahead).push(other);
  }
  const headSha = reqSha(pull, "headRefOid", WHAT);
  const commit = optSha(entry, "headCommit.oid", WHAT) ?? null;
  return { id, headSha, commit, ahead, behind, complete: complete && listed };
}

/**
 * GitHub documents `reason` only as a string. These are the values seen in
 * public repositories; anything else is `unknown`.
 */
const REASONS: ReadonlyMap<string, QueueRemovalReason> = new Map([
  ["merged", "merged"],
  ["failed_checks", "checks-failed"],
  ["checks_timed_out", "checks-timed-out"],
  ["merge_conflict", "conflict"],
  ["manual", "manual"],
]);

const STATES: Readonly<Record<string, MergeQueueEntry["state"]>> = {
  QUEUED: "queued",
  AWAITING_CHECKS: "awaiting_checks",
  MERGEABLE: "mergeable",
  UNMERGEABLE: "unmergeable",
  LOCKED: "locked",
};

/**
 * Builds the merge-queue service.
 *
 * - `enqueue` sends the expected head as GitHub's own guard and also checks
 *   it first, so a stale head is `head_moved` whichever side notices. A
 *   refusal for any other reason is `not_mergeable`.
 * - `lastRemoval` reads the pull request's timeline. `beforeCommit` is the
 *   commit the queue had built, which is where the checks of the batch ran.
 * - `line` reads the entry with everything ahead of it in one query, because
 *   the queue changes all the time.
 * - `enqueue` and `dequeue` are idempotent: a pull request already in the
 *   queue at that head, or already out of it, is left alone.
 * - `dequeue` goes out during a pause of writes, because the queue may merge
 *   meanwhile. No other write does.
 */
export function createMergeQueue(api: GitHubApi, pacer: WritePacer): Required<MergeQueue> {
  async function read(
    pr: PrRef,
  ): Promise<{ id: string; head: Sha; entry: MergeQueueEntry | null }> {
    const pull = pullNode(await api.graphql(ENTRY_QUERY, pullVariables(pr), { repo: pr.repo }));
    const head = reqSha(pull, "headRefOid", WHAT);
    const raw = pull["mergeQueueEntry"];
    const entry = isRecord(raw)
      ? withoutUndefined<MergeQueueEntry>({
          pr,
          // Not the entry's own `headCommit`: that is the batch commit the queue built and tests.
          headSha: head,
          state: ownValue(STATES, reqString(raw, "state", WHAT)) ?? "unknown",
          enqueuedAt: optString(raw, "enqueuedAt", WHAT),
          id: optString(raw, "id", WHAT),
          enqueuedBy: graphqlActor(raw["enqueuer"]) ?? undefined,
        })
      : null;
    return { id: reqString(pull, "id", WHAT), head, entry };
  }

  return {
    async builtOn(repo: RepoRef, batch: Sha): Promise<Sha | null> {
      if (!isFullCommitId(batch)) {
        throw new HostError("validation", "a commit of the queue is read at its full id");
      }
      const path = `${repoPath(repo)}/git/commits/${batch}`;
      const json = await api.json({ method: "GET", path, repo });
      // An answer about another commit says nothing about this one.
      if (reqSha(json, "sha", WHAT) !== batch) {
        throw new HostError("transient", "GitHub answered with another commit");
      }
      const [first] = reqArray(json, "parents", WHAT);
      return first === undefined ? null : reqSha(first, "sha", WHAT);
    },

    async enabledFor(repo: RepoRef, baseBranch: string): Promise<boolean> {
      const data = await api.graphql(
        ENABLED_QUERY,
        { ...ownerAndName(repo), branch: baseBranch },
        { repo },
      );
      if (!isRecord(data["repository"]))
        throw new HostError("not_found", "GitHub has no such repository");
      return isRecord(at(data, "repository.mergeQueue"));
    },

    async entry(pr: PrRef): Promise<MergeQueueEntry | null> {
      return (await read(pr)).entry;
    },

    async enqueue(pr: PrRef, expectedHead: Sha): Promise<void> {
      const expected = expectedHead.toLowerCase();
      const before = await read(pr);
      if (before.head !== expected) {
        throw new HostError("head_moved", "the head changed before the pull request was queued");
      }
      if (before.entry !== null) return;
      try {
        await pacer.run(undefined, () =>
          api.graphql(ENQUEUE, { id: before.id, head: expected }, { repo: pr.repo }),
        );
      } catch (err) {
        if (!isHostError(err, "validation")) throw err;
        // GitHub refused. Reading says whether the head moved or the queue said no.
        const after = await read(pr);
        if (after.entry !== null && after.head === expected) return;
        throw new HostError(
          after.head === expected ? "not_mergeable" : "head_moved",
          after.head === expected
            ? "GitHub refused to queue the pull request"
            : "the head changed before the pull request was queued",
          err.status,
          { cause: err },
        );
      }
    },

    async dequeue(pr: PrRef): Promise<void> {
      const before = await read(pr);
      if (before.entry === null) return;
      const past = { pastWritePause: true } as const;
      await pacer.run(
        undefined,
        () => api.graphql(DEQUEUE, { id: before.id }, { repo: pr.repo, ...past }),
        past,
      );
    },

    async line(pr: PrRef): Promise<QueueLine | null> {
      const data = await api.graphql(LINE_QUERY, pullVariables(pr), { repo: pr.repo });
      return lineOf(pr, pullNode(data));
    },

    async lastRemoval(pr: PrRef): Promise<QueueRemoval | null> {
      const pull = pullNode(await api.graphql(REMOVED_QUERY, pullVariables(pr), { repo: pr.repo }));
      const event = reqArray(pull, "timelineItems.nodes", WHAT).at(-1);
      if (event === undefined) return null;
      return withoutUndefined<QueueRemoval>({
        at: reqString(event, "createdAt", WHAT),
        reason: REASONS.get(optString(event, "reason", WHAT) ?? "") ?? "unknown",
        batchSha: optSha(event, "beforeCommit.oid", WHAT),
      });
    },
  };
}

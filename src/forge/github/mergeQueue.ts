import { HostError, isHostError } from "../types.js";
import type { MergeQueue, MergeQueueEntry, PrRef, RepoRef, Sha } from "../types.js";
import { ownerAndName } from "./api.js";
import type { GitHubApi } from "./api.js";
import { at, isRecord, optSha, optString, reqSha, reqString } from "./json.js";
import { withoutUndefined } from "./json.js";
import { ACTOR_FIELDS, graphqlActor } from "./map.js";
import type { WritePacer } from "./pacing.js";
import { pullNode, pullVariables } from "./pulls.js";

const WHAT = "GitHub response";

const ENABLED_QUERY = `query($owner: String!, $name: String!, $branch: String!) {
  repository(owner: $owner, name: $name) { mergeQueue(branch: $branch) { id } }
}`;

const ENTRY_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      id headRefOid
      mergeQueueEntry { state enqueuedAt headCommit { oid } enqueuer { ${ACTOR_FIELDS} } }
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
 * - `enqueue` and `dequeue` are idempotent: a pull request already in the
 *   queue at that head, or already out of it, is left alone.
 */
export function createMergeQueue(api: GitHubApi, pacer: WritePacer): MergeQueue {
  async function read(
    pr: PrRef,
  ): Promise<{ id: string; head: Sha; entry: MergeQueueEntry | null }> {
    const pull = pullNode(await api.graphql(ENTRY_QUERY, pullVariables(pr), { repo: pr.repo }));
    const head = reqSha(pull, "headRefOid", WHAT);
    const raw = pull["mergeQueueEntry"];
    const entry = isRecord(raw)
      ? withoutUndefined<MergeQueueEntry>({
          pr,
          // The commit the queue is testing for this entry, falling back to the pull request head.
          headSha: optSha(raw, "headCommit.oid", WHAT) ?? head,
          state: STATES[reqString(raw, "state", WHAT)] ?? "unknown",
          enqueuedAt: optString(raw, "enqueuedAt", WHAT),
          enqueuedBy: graphqlActor(raw["enqueuer"]) ?? undefined,
        })
      : null;
    return { id: reqString(pull, "id", WHAT), head, entry };
  }

  return {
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
      await pacer.run(undefined, () => api.graphql(DEQUEUE, { id: before.id }, { repo: pr.repo }));
    },
  };
}

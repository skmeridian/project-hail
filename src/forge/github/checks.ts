import { HostError } from "../types.js";
import type { PrRef, RepoRef, Sha } from "../types.js";
import { repoPath } from "./api.js";
import type { GitHubApi } from "./api.js";
import { at, optInt, optString, reqArray, reqInt, reqSha, reqString } from "./json.js";
import { mapCheckRun, mapCommitStatus, mapRollupContext } from "./map.js";
import { pullNode, pullVariables } from "./pulls.js";
import type { GitHubCheckRun } from "./types.js";

const WHAT = "GitHub response";
const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

/** The check read operations. */
export interface GitHubChecks {
  atCommit(repo: RepoRef, sha: Sha): Promise<GitHubCheckRun[]>;
  /**
   * The checks at a pull request's current head, each marked with whether
   * branch protection requires it for this pull request, plus the head they
   * belong to. A caller that decided on another head must discard the answer.
   */
  atPullRequestHead(pr: PrRef): Promise<{ headSha: Sha; checks: GitHubCheckRun[] }>;
}

const ROLLUP_QUERY = `query($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      headRefOid
      commits(last: 1) {
        nodes {
          commit {
            oid
            statusCheckRollup {
              contexts(first: 100, after: $after) {
                pageInfo { hasNextPage endCursor }
                nodes {
                  __typename
                  ... on CheckRun {
                    databaseId name status conclusion startedAt completedAt permalink
                    isRequired(pullRequestNumber: $number)
                    checkSuite { databaseId app { databaseId slug } workflowRun { runAttempt } }
                  }
                  ... on StatusContext {
                    context state createdAt targetUrl
                    isRequired(pullRequestNumber: $number)
                    creator { __typename login }
                  }
                }
              }
            }
          }
        }
      }
    }
  }
}`;

/**
 * Keeps the newest check run per (App id, name). A re-run creates a new check
 * run with the same name; only the newest counts. Two Apps reporting the same
 * name stay two results, so a check cannot be satisfied by another App using
 * its name. The App is identified by its id, never by its display name.
 */
export function latestCheckRuns(raw: readonly unknown[]): unknown[] {
  const newest = new Map<string, { item: unknown; started: number; id: number }>();
  for (const item of raw) {
    const key = `${String(optInt(item, "app.id", WHAT) ?? "")}\u0000${reqString(item, "name", WHAT)}`;
    const started = Date.parse(optString(item, "started_at", WHAT) ?? "");
    const candidate = {
      item,
      started: Number.isNaN(started) ? 0 : started,
      id: reqInt(item, "id", WHAT),
    };
    const current = newest.get(key);
    if (
      current === undefined ||
      candidate.started > current.started ||
      (candidate.started === current.started && candidate.id > current.id)
    ) {
      newest.set(key, candidate);
    }
  }
  return [...newest.values()].map((entry) => entry.item);
}

/**
 * Builds the check reads.
 *
 * `atCommit` takes a full commit id, never a branch name: a result read "at a
 * branch" could belong to a newer head than the one a decision was made on.
 * It returns check runs and commit statuses together, the newest per name
 * and producer, or throws `truncated`. Every result carries the commit it is
 * for and, where GitHub names the producer, a stable `sourceId`. An empty list means "no checks reported"
 * and is for the caller's policy to judge; it is not success.
 */
export function createChecks(api: GitHubApi): GitHubChecks {
  return {
    async atCommit(repo: RepoRef, sha: Sha): Promise<GitHubCheckRun[]> {
      const commit = sha.toLowerCase();
      if (!FULL_SHA.test(commit)) {
        throw new HostError("validation", "checks are read at a full commit id");
      }
      const base = `${repoPath(repo)}/commits/${commit}`;
      let total = 0;
      const runs = await api.paginate(
        { method: "GET", path: `${base}/check-runs`, repo, query: { filter: "latest" } },
        (page) => {
          total = reqInt(page, "total_count", WHAT);
          return reqArray(page, "check_runs", WHAT);
        },
      );
      if (runs.length < total) {
        throw new HostError("truncated", "GitHub listed fewer check runs than it counted");
      }
      // Statuses come newest first, so the first one seen per context is current.
      const statuses = await api.paginate({ method: "GET", path: `${base}/statuses`, repo });
      const seen = new Set<string>();
      const current = statuses.filter((status) => {
        const key = `${String(optInt(status, "creator.id", WHAT) ?? "")}\u0000${reqString(status, "context", WHAT)}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      return [
        ...latestCheckRuns(runs).map(mapCheckRun),
        ...current.map((status) => mapCommitStatus(status, commit)),
      ];
    },

    async atPullRequestHead(pr: PrRef): Promise<{ headSha: Sha; checks: GitHubCheckRun[] }> {
      let headSha: string | undefined;
      const nodes = await api.graphqlAll(
        ROLLUP_QUERY,
        pullVariables(pr),
        (data) => {
          const pull = pullNode(data);
          const head = reqSha(pull, "headRefOid", WHAT);
          const [last] = reqArray(pull, "commits.nodes", WHAT);
          // The last commit and the head are read in one query; if they differ,
          // or the head moved between pages, the answer is for no single commit.
          if (optString(last, "commit.oid", WHAT)?.toLowerCase() !== head) {
            throw new HostError("transient", "the head moved while its checks were read");
          }
          if (headSha !== undefined && headSha !== head) {
            throw new HostError("transient", "the head moved while its checks were read");
          }
          headSha = head;
          // No rollup at all means nothing has reported for this commit.
          return (
            at(last, "commit.statusCheckRollup.contexts") ?? {
              nodes: [],
              pageInfo: { hasNextPage: false },
            }
          );
        },
        { repo: pr.repo },
      );
      if (headSha === undefined) throw new HostError("transient", "the head could not be read");
      const head = headSha;
      const newest = new Map<string, GitHubCheckRun>();
      for (const node of nodes) {
        const check = mapRollupContext(node, head);
        const key = `${check.origin}\u0000${check.app?.id ?? check.source ?? ""}\u0000${check.name}`;
        const current = newest.get(key);
        const stamp = (run: GitHubCheckRun): number =>
          Date.parse(run.startedAt ?? run.createdAt ?? "") || 0;
        if (current === undefined || stamp(check) >= stamp(current)) newest.set(key, check);
      }
      return { headSha: head, checks: [...newest.values()] };
    },
  };
}

import { HostError, isHostError } from "../types.js";
import type { CheckAnnotation, Checks, PrRef, RepoRef, Sha } from "../types.js";
import { isFullCommitId } from "../../util/commitId.js";
import { ownerAndName, repoPath } from "./api.js";
import type { GitHubApi } from "./api.js";
import { at, optInt, optSha, optString, reqArray, reqInt, reqSha, reqString } from "./json.js";
import {
  ACTOR_FIELDS,
  mapAnnotation,
  mapCheckRun,
  mapCommitStatus,
  mapRollupContext,
} from "./map.js";
import type { WorkflowOrigin } from "./map.js";
import { pullNode, pullVariables } from "./pulls.js";
import { createRequiredChecks } from "./requiredChecks.js";
import type { MayWriteContents } from "./requiredChecks.js";
import type { GitHubCheckRun } from "./types.js";

const WHAT = "GitHub response";

/** The check read operations. */
export interface GitHubChecks extends Required<Pick<Checks, "requiredFor" | "annotations">> {
  /**
   * The checks at a commit. A workflow file is compared with the head of
   * `baseBranch`; without it the default branch's head is used.
   */
  atCommit(
    repo: RepoRef,
    sha: Sha,
    options?: { readonly baseBranch?: string },
  ): Promise<GitHubCheckRun[]>;
  /**
   * The checks at a pull request's current head, each marked with whether
   * branch protection requires it for this pull request, plus the head they
   * belong to. A caller that decided on another head must discard the answer.
   * A check produced by a workflow also says whether that workflow file is
   * identical at the base commit (`workflowMatchesBase`).
   */
  atPullRequestHead(pr: PrRef): Promise<{ headSha: Sha; checks: GitHubCheckRun[] }>;
}

const ROLLUP_QUERY = `query($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      headRefOid baseRefOid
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
                    checkSuite { databaseId app { databaseId slug } workflowRun { runAttempt file { path } } }
                  }
                  ... on StatusContext {
                    context state createdAt targetUrl
                    isRequired(pullRequestNumber: $number)
                    creator { ${ACTOR_FIELDS} }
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
 * Keeps the newest check run per (App id, workflow, name). A re-run creates
 * a new check run with the same name; only the newest counts. Two Apps, or
 * two workflows, reporting the same name stay separate results, so a check
 * cannot be satisfied by another producer using its name.
 *
 * "Newest" is the highest check-run id, which GitHub assigns in creation
 * order. Start times are not used: a re-run that is still queued has none,
 * and must not lose to the older completed run it replaces.
 */
export function latestCheckRuns(
  raw: readonly unknown[],
  workflowOf: (item: unknown) => WorkflowOrigin | undefined = () => undefined,
): unknown[] {
  const newest = new Map<string, { item: unknown; id: number }>();
  for (const item of raw) {
    const key = JSON.stringify([
      optInt(item, "app.id", WHAT) ?? null,
      workflowOf(item)?.path ?? null,
      reqString(item, "name", WHAT),
    ]);
    const id = reqInt(item, "id", WHAT);
    const current = newest.get(key);
    if (current === undefined || id > current.id) newest.set(key, { item, id });
  }
  return [...newest.values()].map((entry) => entry.item);
}

const BLOBS_QUERY = `query($owner: String!, $name: String!, $head: String!, $base: String!) {
  repository(owner: $owner, name: $name) {
    head: object(expression: $head) { __typename oid }
    base: object(expression: $base) { __typename oid }
  }
}`;

const BRANCH_HEAD_QUERY = `query($owner: String!, $name: String!, $ref: String!) {
  repository(owner: $owner, name: $name) { ref(qualifiedName: $ref) { target { oid } } }
}`;

const DEFAULT_HEAD_QUERY = `query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) { defaultBranchRef { name target { oid } } }
}`;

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
export function createChecks(api: GitHubApi, mayWriteContents?: MayWriteContents): GitHubChecks {
  /**
   * The workflow run behind each check suite at a commit. Without permission
   * to read workflow runs the map is empty, and an Actions check then has no
   * `sourceId`: it is reported, but cannot satisfy a bound requirement.
   */
  async function workflowsAt(repo: RepoRef, commit: Sha): Promise<Map<number, WorkflowOrigin>> {
    const found = new Map<number, { origin: WorkflowOrigin; attempt: number }>();
    let runs: unknown[];
    try {
      runs = await api.paginate(
        {
          method: "GET",
          path: `${repoPath(repo)}/actions/runs`,
          repo,
          query: { head_sha: commit },
        },
        (page) => reqArray(page, "workflow_runs", WHAT),
      );
    } catch (err) {
      if (isHostError(err, "forbidden") || isHostError(err, "not_found")) return new Map();
      throw err;
    }
    for (const run of runs) {
      const suite = optInt(run, "check_suite_id", WHAT);
      if (suite === undefined) continue;
      const attempt = optInt(run, "run_attempt", WHAT) ?? 0;
      const path = optString(run, "path", WHAT);
      if ((found.get(suite)?.attempt ?? -1) >= attempt) continue;
      found.set(suite, {
        attempt,
        origin: {
          // A path may carry an `@ref` suffix for a workflow from another repository.
          ...(path === undefined ? {} : { path }),
          ...(attempt > 0 ? { runAttempt: attempt } : {}),
        },
      });
    }
    return new Map([...found].map(([suite, entry]) => [suite, entry.origin]));
  }

  /**
   * True when the file at `path` is byte-for-byte the same at both commits
   * (same blob id). False when it is missing on either side or differs.
   */
  async function sameFile(repo: RepoRef, head: Sha, base: Sha, path: string): Promise<boolean> {
    const data = await api.graphql(
      BLOBS_QUERY,
      { ...ownerAndName(repo), head: `${head}:${path}`, base: `${base}:${path}` },
      { repo },
    );
    const oid = (side: string): string | undefined =>
      at(data, `repository.${side}.__typename`) === "Blob"
        ? optString(data, `repository.${side}.oid`, WHAT)
        : undefined;
    const atHead = oid("head");
    return atHead !== undefined && atHead === oid("base");
  }

  /**
   * Where the histories of two commits parted. Null when GitHub names no such
   * commit, now and next time. Only a read that may pass on retry throws, so
   * that the same pull request does not get one reason now and another later.
   */
  async function mergeBase(repo: RepoRef, base: Sha, head: Sha): Promise<Sha | null> {
    try {
      const path = `${repoPath(repo)}/compare/${base}...${head}`;
      const answer = await api.json({ method: "GET", path, repo, query: { per_page: "1" } });
      return reqSha(answer, "merge_base_commit.sha", WHAT);
    } catch (err) {
      const lasting = ["forbidden", "not_found", "validation"] as const;
      if (lasting.some((kind) => isHostError(err, kind))) return null;
      throw err;
    }
  }

  /**
   * Marks each workflow check with whether its workflow file at `head` is
   * identical to the one at the base commit, and withholds the `sourceId` of
   * one that is not. As far as GitHub documents it, a pull request run takes
   * the workflow from the merge commit of head and base, and so with the pull
   * request's edits: a workflow it added or edited proves nothing, and its
   * result must not satisfy a requirement bound to a source. That has not been
   * tried on a real repository. What is compared is the file at the head, so a
   * difference says which version the branch holds, not which one ran.
   * A base without a name is the default branch. That is the rule on purpose,
   * also for a pull request into another branch: everybody who may push can
   * change a feature branch, and a workflow with it. The caller names a branch
   * only when the operator listed it as one to merge into. A named branch that
   * is not there throws: falling back to the default branch would judge by
   * another rule than the one that was asked for.
   * A workflow from another repository never matches.
   *
   * A result that is withheld says so (`otherWorkflow`), with the side that
   * changed the file: it is the head when the file there is not the one the two
   * histories last shared.
   */
  async function bindToBase(
    repo: RepoRef,
    head: Sha,
    base: Sha | { readonly branch: string | undefined },
    checks: readonly GitHubCheckRun[],
  ): Promise<GitHubCheckRun[]> {
    if (!checks.some((check) => check.workflowPath !== undefined)) return [...checks];
    let against: Sha | undefined;
    let branch: string | undefined;
    if (typeof base === "string") {
      against = base;
    } else if (base.branch !== undefined) {
      branch = base.branch;
      const variables = { ...ownerAndName(repo), ref: `refs/heads/${branch}` };
      const data = await api.graphql(BRANCH_HEAD_QUERY, variables, { repo });
      against = optSha(data, "repository.ref.target.oid", WHAT);
      if (against === undefined) {
        throw new HostError("not_found", "the branch to compare workflow files with is not there");
      }
    } else {
      const data = await api.graphql(DEFAULT_HEAD_QUERY, ownerAndName(repo), { repo });
      against = optSha(data, "repository.defaultBranchRef.target.oid", WHAT);
      branch = optString(data, "repository.defaultBranchRef.name", WHAT);
    }
    let parted: Promise<Sha | null> | undefined;
    const sides = new Map<string, "head" | "branch" | null>();
    const sideOf = async (path: string, compared: Sha): Promise<"head" | "branch" | null> => {
      const known = sides.get(path);
      if (known !== undefined) return known;
      const shared = await (parted ??= mergeBase(repo, compared, head));
      const same = shared === null ? null : await sameFile(repo, head, shared, path);
      const side = same === null ? null : same ? "branch" : "head";
      sides.set(path, side);
      return side;
    };
    const matches = new Map<string, boolean>();
    const out: GitHubCheckRun[] = [];
    for (const check of checks) {
      const path = check.workflowPath;
      if (path === undefined) {
        out.push(check);
        continue;
      }
      let same = matches.get(path);
      if (same === undefined) {
        same =
          against !== undefined &&
          !path.includes("@") &&
          (await sameFile(repo, head, against, path));
        matches.set(path, same);
      }
      const { sourceId, ...rest } = check;
      if (same || sourceId === undefined || against === undefined || path.includes("@")) {
        out.push({
          ...rest,
          ...(same && sourceId !== undefined ? { sourceId } : {}),
          workflowMatchesBase: same,
        });
        continue;
      }
      const changedBy = await sideOf(path, against);
      const otherWorkflow = {
        ...{ withheldSourceId: sourceId, path },
        ...(branch === undefined ? {} : { branch }),
        ...(changedBy === null ? {} : { changedBy }),
      };
      out.push({ ...rest, otherWorkflow, workflowMatchesBase: false });
    }
    return out;
  }

  return {
    requiredFor: createRequiredChecks(api, mayWriteContents),

    async annotations(repo, id, signal): Promise<CheckAnnotation[]> {
      if (!/^\d+$/u.test(id)) throw new HostError("validation", "not a check run id");
      const page = await api.json({
        method: "GET",
        path: `${repoPath(repo)}/check-runs/${id}/annotations`,
        repo,
        query: { per_page: "100" },
        ...(signal === undefined ? {} : { signal }),
      });
      if (!Array.isArray(page)) throw new HostError("transient", "GitHub listed no annotations");
      return page.map(mapAnnotation);
    },

    async atCommit(
      repo: RepoRef,
      sha: Sha,
      options: { readonly baseBranch?: string } = {},
    ): Promise<GitHubCheckRun[]> {
      const commit = sha.toLowerCase();
      if (!isFullCommitId(commit)) {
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
      const workflows = await workflowsAt(repo, commit);
      const workflowOf = (run: unknown): WorkflowOrigin | undefined =>
        workflows.get(optInt(run, "check_suite.id", WHAT) ?? -1);
      return [
        ...(await bindToBase(
          repo,
          commit,
          { branch: options.baseBranch },
          latestCheckRuns(runs, workflowOf).map((run) => mapCheckRun(run, workflowOf(run))),
        )),
        ...current.map((status) => mapCommitStatus(status, commit)),
      ];
    },

    async atPullRequestHead(pr: PrRef): Promise<{ headSha: Sha; checks: GitHubCheckRun[] }> {
      let headSha: string | undefined;
      let baseSha: string | undefined;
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
          baseSha = reqSha(pull, "baseRefOid", WHAT);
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
      if (headSha === undefined || baseSha === undefined) {
        throw new HostError("transient", "the head could not be read");
      }
      const head = headSha;
      const base = baseSha;
      const newest = new Map<string, { check: GitHubCheckRun; order: number }>();
      for (const node of nodes) {
        const check = mapRollupContext(node, head);
        const key = JSON.stringify([
          check.origin,
          check.sourceId ?? check.source ?? null,
          check.workflowPath ?? null,
          check.name,
        ]);
        // Check runs order by id (a queued re-run has no start time yet);
        // statuses have no id and order by creation time.
        const order = optInt(node, "databaseId", WHAT) ?? (Date.parse(check.createdAt ?? "") || 0);
        const current = newest.get(key);
        if (current === undefined || order >= current.order) newest.set(key, { check, order });
      }
      const checks = await bindToBase(
        pr.repo,
        head,
        base,
        [...newest.values()].map((entry) => entry.check),
      );
      return { headSha: head, checks };
    },
  };
}

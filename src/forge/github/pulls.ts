import { isFullCommitId } from "../../util/commitId.js";
import { HostError, isHostError } from "../types.js";
import type { ChangedFile, PrFilter, PrRef, PrSize } from "../types.js";
import type { PullRequests, RepoRef, Sha } from "../types.js";
import { encodeRefPath, ownerAndName, repoPath } from "./api.js";
import type { GitHubApi } from "./api.js";
import { at, isRecord, optString, reqBool, reqInt, reqSha, reqString } from "./json.js";
import type { JsonRecord } from "./json.js";
import { mapChangedFile, mapPullRequest } from "./map.js";
import type { GitHubMergeability, GitHubPullRequest, MergeBlockedReason } from "./types.js";

const WHAT = "GitHub response";

/** "List pull requests files" never returns more than this many files, however many pages are read. */
const FILES_CAP = 3000;
/** Most pages of closing issues that are read. One pull request closes one issue or two. */
const CLOSING_ISSUES_PAGES = 10;

/** The pull request read operations, with GitHub's richer return types. */
export interface GitHubPullRequestReads extends Pick<
  PullRequests,
  "list" | "size" | "files" | "diff" | "mergedWith" | "closes" | "mergedInto"
> {
  get(pr: PrRef): Promise<GitHubPullRequest>;
  list(repo: RepoRef, filter?: PrFilter): Promise<GitHubPullRequest[]>;
  mergeability(pr: PrRef): Promise<GitHubMergeability>;
}

/** REST path of one pull request. */
export function pullPath(pr: PrRef): string {
  if (!Number.isSafeInteger(pr.number) || pr.number <= 0) {
    throw new HostError("validation", "a pull request number is a positive integer");
  }
  return `${repoPath(pr.repo)}/pulls/${String(pr.number)}`;
}

/** GraphQL variables that address one pull request. */
export function pullVariables(pr: PrRef): { owner: string; name: string; number: number } {
  return { ...ownerAndName(pr.repo), number: pr.number };
}

/**
 * The `repository.pullRequest` object of a GraphQL answer. GitHub answers a
 * missing pull request with a null field; that is `not_found`, never an
 * object with defaults.
 */
export function pullNode(data: JsonRecord): JsonRecord {
  const node = at(data, "repository.pullRequest");
  if (!isRecord(node)) throw new HostError("not_found", "GitHub has no such pull request");
  return node;
}

const MERGEABILITY_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      headRefOid isDraft mergeable mergeStateStatus isInMergeQueue reviewDecision
      autoMergeRequest { enabledAt }
    }
  }
}`;

const CLOSING_ISSUES_QUERY = `query($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      closingIssuesReferences(first: 100, after: $after) {
        nodes { number repository { nameWithOwner } }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
}`;

/**
 * Pure mapping of GitHub's mergeability fields. `mergeStateStatus` names one
 * reason at a time, so the absence of a reason proves nothing; in particular
 * `behindBase` is set only when GitHub says so. `UNKNOWN` stays unknown: it
 * means "still computing" and is neither mergeable nor refused.
 */
export function mapMergeability(node: unknown): GitHubMergeability {
  const mergeable = reqString(node, "mergeable", WHAT);
  const status = reqString(node, "mergeStateStatus", WHAT);
  const draft = reqBool(node, "isDraft", WHAT);
  const conflicts =
    mergeable === "MERGEABLE" ? "none" : mergeable === "CONFLICTING" ? "conflicting" : "unknown";
  const reasons = new Set<MergeBlockedReason>();
  if (conflicts === "conflicting" || status === "DIRTY") reasons.add("conflicts");
  if (status === "BEHIND") reasons.add("behind-base");
  if (draft || status === "DRAFT") reasons.add("draft");
  if (status === "BLOCKED") {
    reasons.add("protection");
    const decision = at(node, "reviewDecision");
    if (decision === "REVIEW_REQUIRED" || decision === "CHANGES_REQUESTED") {
      reasons.add("review-required");
    }
  }
  if (status === "UNSTABLE") reasons.add("checks-unstable");
  const clean = status === "CLEAN" || status === "HAS_HOOKS";
  // Anything not recognised, and a pending computation, is "unknown".
  const known = clean || reasons.size > 0;
  if (!known || conflicts === "unknown") reasons.add("unknown");
  const unknown = reasons.has("unknown");
  return {
    conflicts,
    ...(status === "BEHIND" ? { behindBase: true } : {}),
    hostVerdict: unknown
      ? "unknown"
      : status === "UNSTABLE"
        ? "unstable"
        : reasons.size === 0
          ? "clean"
          : "blocked",
    raw: `${mergeable}/${status}`,
    headSha: reqSha(node, "headRefOid", WHAT),
    draft,
    inMergeQueue: reqBool(node, "isInMergeQueue", WHAT),
    autoMerge: isRecord(at(node, "autoMergeRequest")),
    blockedReasons: [...reasons],
  };
}

/**
 * Builds the pull request reads.
 *
 * - `list` returns every match or throws `truncated`.
 * - `files` throws `truncated` when GitHub's own cap hides files.
 * - `diff` throws `truncated` when GitHub refuses the diff as too large.
 */
export function createPullRequestReads(api: GitHubApi): GitHubPullRequestReads {
  async function get(pr: PrRef): Promise<GitHubPullRequest> {
    return mapPullRequest(
      await api.json({ method: "GET", path: pullPath(pr), repo: pr.repo }),
      pr.repo,
    );
  }

  async function size(pr: PrRef): Promise<PrSize> {
    const json = await api.json({ method: "GET", path: pullPath(pr), repo: pr.repo });
    return {
      changedFiles: reqInt(json, "changed_files", WHAT),
      additions: reqInt(json, "additions", WHAT),
      deletions: reqInt(json, "deletions", WHAT),
    };
  }

  return {
    get,
    size,

    async list(repo: RepoRef, filter: PrFilter = {}): Promise<GitHubPullRequest[]> {
      const state = filter.state ?? "open";
      const since = filter.updatedSince === undefined ? undefined : Date.parse(filter.updatedSince);
      if (since !== undefined && Number.isNaN(since)) {
        throw new HostError("validation", "updatedSince is not a timestamp");
      }
      // An unreadable time is kept: dropping it could hide a change.
      const older = (item: unknown): boolean =>
        since !== undefined && Date.parse(optString(item, "updated_at", WHAT) ?? "") < since;
      const raw = await api.paginate(
        {
          method: "GET",
          path: `${repoPath(repo)}/pulls`,
          repo,
          query: {
            // GitHub has no "merged" filter: merged pull requests are closed ones.
            state: state === "merged" ? "closed" : state,
            // The head filter is `<owner>:<branch>`; only same-repository heads are matched.
            head:
              filter.headBranch === undefined
                ? undefined
                : `${ownerAndName(repo).owner}:${filter.headBranch}`,
            base: filter.baseBranch,
            sort: "updated",
            direction: "desc",
          },
        },
        undefined,
        // Asked for newest first, but one row out of order must not hide the rest: only a page
        // with nothing recent on it ends the read.
        since === undefined ? undefined : (page) => page.length > 0 && page.every(older),
      );
      return raw
        .filter((item) => !older(item))
        .map((item) => mapPullRequest(item, repo))
        .filter((pull) => state !== "merged" || pull.state === "merged")
        .filter((pull) => filter.label === undefined || pull.labels.includes(filter.label));
    },

    async mergeability(pr: PrRef): Promise<GitHubMergeability> {
      const data = await api.graphql(MERGEABILITY_QUERY, pullVariables(pr), { repo: pr.repo });
      return mapMergeability(pullNode(data));
    },

    async mergedInto(pr: PrRef, branch: string): Promise<boolean> {
      // Documented for all three ways to merge; before the merge it names a test merge.
      const merged = await api.json({ method: "GET", path: pullPath(pr), repo: pr.repo });
      if (at(merged, "merged") !== true || at(merged, "merge_commit_sha") === null) return false;
      const made = reqSha(merged, "merge_commit_sha", WHAT);
      let raw: unknown;
      try {
        raw = await api.json({
          method: "GET",
          path: `${repoPath(pr.repo)}/compare/${made}...${encodeRefPath(branch)}`,
          repo: pr.repo,
          // Only the relation is wanted: the first page would carry the changed files too.
          query: { per_page: "1", page: "2" },
        });
      } catch (error) {
        // The repository was read just now, so the commit is what is missing, as after a rewrite.
        if (isHostError(error, "not_found")) return false;
        throw error;
      }
      // Seen from the merge, a branch that contains it is the same commit or ahead of it.
      const status = at(raw, "status");
      return status === "ahead" || status === "identical";
    },

    async closes(
      pr: PrRef,
    ): Promise<readonly { readonly repo: string; readonly number: number }[]> {
      const found: { repo: string; number: number }[] = [];
      let after: string | null = null;
      const cursors = new Set<string>();
      for (;;) {
        if (cursors.size >= CLOSING_ISSUES_PAGES)
          throw new HostError("truncated", "the pull request closes more issues than are read");
        const data = await api.graphql(
          CLOSING_ISSUES_QUERY,
          { ...pullVariables(pr), after },
          { repo: pr.repo },
        );
        const connection = at(pullNode(data), "closingIssuesReferences");
        if (
          !isRecord(connection) ||
          !Array.isArray(connection["nodes"]) ||
          !isRecord(connection["pageInfo"]) ||
          typeof connection["pageInfo"]["hasNextPage"] !== "boolean"
        )
          throw new HostError("truncated", "GitHub did not return the complete closing issue list");
        for (const item of connection["nodes"]) {
          if (
            !isRecord(item) ||
            typeof item["number"] !== "number" ||
            !Number.isSafeInteger(item["number"]) ||
            item["number"] <= 0
          )
            throw new HostError("truncated", "GitHub returned an incomplete closing issue");
          const number = item["number"];
          const repository = at(item, "repository");
          if (!isRecord(repository) || typeof repository["nameWithOwner"] !== "string")
            throw new HostError("truncated", "GitHub returned an incomplete closing issue");
          const repo = repository["nameWithOwner"];
          found.push({ repo, number });
        }
        const pageInfo = connection["pageInfo"];
        const hasNextPage = pageInfo["hasNextPage"];
        if (!hasNextPage) return found;
        const cursor = pageInfo["endCursor"];
        if (typeof cursor !== "string" || cursor.length === 0)
          throw new HostError("truncated", "GitHub did not return the next closing issue cursor");
        if (cursors.has(cursor))
          throw new HostError("truncated", "GitHub repeated a closing issue page");
        cursors.add(cursor);
        after = cursor;
      }
    },

    async files(pr: PrRef): Promise<ChangedFile[]> {
      const raw = await api.paginate({
        method: "GET",
        path: `${pullPath(pr)}/files`,
        repo: pr.repo,
      });
      if (raw.length >= FILES_CAP && (await size(pr)).changedFiles > raw.length) {
        throw new HostError("truncated", "the pull request changes more files than GitHub lists");
      }
      return raw.map(mapChangedFile);
    },

    async mergedWith(repo: RepoRef, commit: Sha, baseBranch: string): Promise<number | null> {
      if (!isFullCommitId(commit)) {
        throw new HostError("validation", "a commit is named by its full id");
      }
      // Outside the default branch GitHub lists open pull requests too: only a merged one counts.
      const raw = await api.paginate({
        method: "GET",
        path: `${repoPath(repo)}/commits/${commit}/pulls`,
        repo,
      });
      const merged = raw
        .map((item) => mapPullRequest(item, repo))
        .filter((pull) => pull.state === "merged" && pull.baseBranch === baseBranch);
      return merged.length === 1 ? (merged[0]?.ref.number ?? null) : null;
    },

    async diff(pr: PrRef): Promise<string> {
      try {
        const response = await api.rest({
          method: "GET",
          path: pullPath(pr),
          repo: pr.repo,
          accept: "application/vnd.github.diff",
        });
        return response.text;
      } catch (err) {
        // 406: GitHub will not render a diff this large.
        if (isHostError(err) && err.status === 406) {
          throw new HostError(
            "truncated",
            "the pull request diff is too large for GitHub to return",
            406,
            {
              cause: err,
            },
          );
        }
        throw err;
      }
    },
  };
}

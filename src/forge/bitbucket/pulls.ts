import { HostError } from "../types.js";
import type { ChangedFile, Mergeability, PrFilter, PrRef, PrSize } from "../types.js";
import type { PullRequest, PullRequests, RepoRef } from "../types.js";
import type { BitbucketClient } from "./client.js";
import { prPath, repoPath } from "./config.js";
import { accountIdOf, asRecord, asString, dig, digString, needId, needRecord } from "./wire.js";
import { needString, toActor, toPrState } from "./wire.js";
import type { Wire } from "./wire.js";

/** The read half of {@link PullRequests}. */
export type PullRequestReads = Pick<
  PullRequests,
  "get" | "list" | "mergeability" | "size" | "files" | "diff"
>;

// The list endpoint leaves these out unless asked; `reviewer` consent needs them.
const LIST_FIELDS = encodeURIComponent("+values.reviewers,+values.participants");
const NATIVE_STATES = {
  open: ["OPEN"],
  merged: ["MERGED"],
  closed: ["DECLINED", "SUPERSEDED"],
  all: ["OPEN", "MERGED", "DECLINED", "SUPERSEDED"],
} as const;

/**
 * Maps a pull request object. `headSha` and `mergeCommit` are always full
 * commit ids: Bitbucket abbreviates them on this object, so each is resolved
 * through the commit endpoint (in the source repository for the head, which
 * for a fork is the only place the commit is guaranteed to exist).
 */
export async function toPullRequest(
  client: BitbucketClient,
  repo: RepoRef,
  raw: Wire,
): Promise<PullRequest> {
  const number = needId(raw["id"], "pullrequest.id");
  const state = toPrState(raw["state"]);
  const sourceSlug = digString(raw, "source", "repository", "full_name");
  const destinationSlug = digString(raw, "destination", "repository", "full_name") ?? repo.slug;
  // The id of the repository that has the name now: what the lease is checked against.
  const repoId = accountIdOf(digString(raw, "destination", "repository", "uuid"));
  const headSha = await client.fullSha(
    sourceSlug ?? repo.slug,
    needString(dig(raw, "source", "commit", "hash"), "pullrequest.source.commit.hash"),
    repo.forgeId,
  );
  const mergeHash = digString(raw, "merge_commit", "hash");
  const mergedAt = asString(raw["closed_on"]);
  const reviewers = Array.isArray(raw["reviewers"]) ? raw["reviewers"] : [];
  return {
    ref: { repo: repoId === undefined ? repo : { ...repo, id: repoId }, number },
    hostId: String(number),
    state,
    draft: raw["draft"] === true,
    title: asString(raw["title"]) ?? "",
    body: asString(raw["description"]) ?? digString(raw, "summary", "raw") ?? "",
    author: toActor(raw["author"], "pullrequest.author"),
    headBranch: needString(dig(raw, "source", "branch", "name"), "pullrequest.source.branch"),
    headSha,
    // A deleted fork has no repository any more; treat it as foreign so Hail never pushes.
    headIsFork: sourceSlug === null || sourceSlug.toLowerCase() !== destinationSlug.toLowerCase(),
    baseBranch: needString(
      dig(raw, "destination", "branch", "name"),
      "pullrequest.destination.branch",
    ),
    labels: [],
    requestedReviewers: reviewers.map((reviewer) => toActor(reviewer, "pullrequest.reviewers[]")),
    updatedAt: needString(raw["updated_on"], "pullrequest.updated_on"),
    ...(state === "merged" && mergedAt !== null ? { mergedAt } : {}),
    ...(state === "merged" && mergeHash !== null
      ? { mergeCommit: await client.fullSha(repo.slug, mergeHash, repo.forgeId) }
      : {}),
    url:
      digString(raw, "links", "html", "href") ??
      `${client.options.webBase}/${repo.slug}/pull-requests/${String(number)}`,
  };
}

/** Builds the list query. Values go into a BBQL string literal, so a quote or backslash is refused, not escaped. */
function listQuery(filter: PrFilter): string {
  const params = NATIVE_STATES[filter.state ?? "open"].map((state) => `state=${state}`);
  const clauses: string[] = [];
  for (const [field, value] of [
    ["source.branch.name", filter.headBranch],
    ["destination.branch.name", filter.baseBranch],
  ] as const) {
    if (value === undefined) continue;
    if (/["\\\r\n]/u.test(value)) {
      throw new HostError("validation", "bitbucket: a branch filter cannot hold quotes");
    }
    clauses.push(`${field} = "${value}"`);
  }
  if (filter.updatedSince !== undefined) {
    const since = new Date(filter.updatedSince);
    if (Number.isNaN(since.getTime())) {
      throw new HostError("validation", "bitbucket: updatedSince is not a timestamp");
    }
    clauses.push(`updated_on >= ${since.toISOString()}`);
  }
  if (clauses.length > 0) params.push(`q=${encodeURIComponent(clauses.join(" AND "))}`);
  params.push("pagelen=50", `fields=${LIST_FIELDS}`);
  return params.join("&");
}

function toMergeability(checks: readonly unknown[]): Mergeability {
  let conflicts: Mergeability["conflicts"] = "unknown";
  let unsettled = false;
  const blocking: string[] = [];
  for (const entry of checks) {
    const check = needRecord(entry, "mergeability check");
    const type = needString(check["type"], "mergeability check type");
    const status = asString(check["status"]);
    if (type === "git_mergeability_check") {
      const reason = asString(check["reason"]);
      if (status === "PASSED" && reason === "clean") conflicts = "none";
      else if (reason === "conflicts" || reason === "merge_impossible") conflicts = "conflicting";
    }
    if (check["blocking"] === true) blocking.push(digString(check, "check", "kind") ?? type);
    // Anything but a documented "passed" or "skipped" leaves the verdict open.
    else if (status !== "PASSED" && status !== "SKIPPED") unsettled = true;
  }
  const raw = blocking.join(",").slice(0, 300);
  return {
    conflicts,
    hostVerdict: blocking.length > 0 ? "blocked" : unsettled ? "unknown" : "clean",
    ...(raw === "" ? {} : { raw }),
  };
}

function toChangedFile(raw: Wire): ChangedFile {
  const oldPath = digString(raw, "old", "path");
  const newPath = digString(raw, "new", "path");
  const path = newPath ?? oldPath;
  if (path === null) throw new HostError("validation", "bitbucket: a diffstat entry has no path");
  const native = asString(raw["status"]);
  const status: ChangedFile["status"] =
    native === "added" || native === "removed" || native === "modified" || native === "renamed"
      ? native
      : "other";
  return {
    path,
    status,
    ...(status === "renamed" && oldPath !== null ? { previousPath: oldPath } : {}),
  };
}

/** Pull request reads over the Bitbucket Cloud REST API. Every one throws `HostError` rather than guess. */
export function createPullRequestReads(client: BitbucketClient): PullRequestReads {
  const { options } = client;
  const diffstat = (pr: PrRef): Promise<Wire[]> =>
    client.list(`${prPath(options, pr)}/diffstat`, pr.repo);

  const get = async (pr: PrRef): Promise<PullRequest> =>
    toPullRequest(client, pr.repo, await client.getObject(prPath(options, pr), pr.repo));

  return {
    get,
    async list(repo, filter = {}) {
      if (filter.label !== undefined) {
        throw new HostError("unsupported", "bitbucket: pull requests have no labels");
      }
      const path = `${repoPath(options, repo)}/pullrequests?${listQuery(filter)}`;
      const out: PullRequest[] = [];
      for (const raw of await client.list(path, repo)) {
        // Without the reviewer list a pull request would read as "nobody asked
        // the bot"; when the list omitted it, read the pull request itself.
        out.push(
          Array.isArray(raw["reviewers"])
            ? await toPullRequest(client, repo, raw)
            : await get({ repo, number: needId(raw["id"], "pullrequest.id") }),
        );
      }
      return out;
    },
    async mergeability(pr) {
      const body = await client.getObject(`${prPath(options, pr)}/mergeability/checks`, pr.repo);
      const values = body["values"];
      if (!Array.isArray(values)) {
        throw new HostError("validation", "bitbucket: mergeability checks have no values");
      }
      return toMergeability(values);
    },
    async size(pr): Promise<PrSize> {
      const entries = await diffstat(pr);
      const sum = (key: string): number | null => {
        let total = 0;
        for (const entry of entries) {
          const lines = entry[key];
          if (typeof lines !== "number") return null;
          total += lines;
        }
        return total;
      };
      return {
        changedFiles: entries.length,
        additions: sum("lines_added"),
        deletions: sum("lines_removed"),
      };
    },
    async files(pr) {
      return (await diffstat(pr)).map(toChangedFile);
    },
    async diff(pr) {
      return client.getText(`${prPath(options, pr)}/diff`, pr.repo);
    },
  };
}

/** The participants of a pull request object: reviewers, approvers and commenters with their position. */
export function participantsOf(raw: Wire): readonly Wire[] {
  const participants = raw["participants"];
  if (!Array.isArray(participants)) {
    throw new HostError("validation", "bitbucket: pull request has no participants list");
  }
  return participants.map((entry) => needRecord(asRecord(entry), "participant"));
}

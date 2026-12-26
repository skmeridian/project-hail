import { HostError } from "../types.js";
import type { ChangedFile, Mergeability, PrFilter, PrRef, PrSize } from "../types.js";
import type { PullRequest, RepoRef, Sha } from "../types.js";
import { isFullCommitId } from "../../util/commitId.js";
import { repoWebUrl } from "./context.js";
import type { AdoContext } from "./context.js";
import { actorOf, changeStatusOf, labelNamesOf, mergeabilityOf, prStateOf } from "./mappers.js";
import { repoPath } from "./mappers.js";
import { branchOfRef, prApiPath, prSubPath, refOfBranch, repoApiPath } from "./slug.js";
import { iterationChangesSchema, iterationSchema, labelSchema } from "./wire.js";
import { pullRequestSchema, refSchema } from "./wire.js";
import type { WirePullRequest } from "./wire.js";

/** The list endpoint cuts descriptions at this many characters; a longer one needs the single read. */
const LIST_DESCRIPTION_LIMIT = 400;

/** Refs requested when looking up one branch; the endpoint's documented maximum. */
const REF_PAGE = 1000;

const STATUS_FILTER: Readonly<Record<NonNullable<PrFilter["state"]>, string>> = {
  open: "active",
  closed: "abandoned",
  merged: "completed",
  all: "all",
};

/**
 * Pull request reads. Every method asks the service and throws `HostError`
 * when it cannot answer; none substitutes a default. Labels in particular
 * are always read from the service, because label consent depends on them.
 */
export class AdoPullRequestReads {
  constructor(private readonly ctx: AdoContext) {}

  /** The raw pull request, for callers inside the adapter that need fields the domain type lacks. */
  async wire(pr: PrRef): Promise<WirePullRequest> {
    return this.ctx.client.json(
      pullRequestSchema,
      "pull request",
      "GET",
      prApiPath(pr),
      {},
      undefined,
      {
        repo: pr.repo,
      },
    );
  }

  async get(pr: PrRef): Promise<PullRequest> {
    return this.complete(pr, await this.wire(pr));
  }

  /**
   * Every match, or `truncated`. `updatedSince` is honoured only as far as the
   * service allows: it has no "updated" time, so open pull requests are all
   * returned (a superset is safe for polling) and closed ones are filtered by
   * their close time.
   */
  async list(repo: RepoRef, filter: PrFilter = {}): Promise<PullRequest[]> {
    const state = filter.state ?? "open";
    const byCloseTime = filter.updatedSince !== undefined && state !== "open" && state !== "all";
    const found = await this.ctx.client.listPaged(
      pullRequestSchema,
      "pull request list",
      `${repoApiPath(repo)}/pullrequests`,
      {
        "searchCriteria.status": STATUS_FILTER[state],
        "searchCriteria.sourceRefName":
          filter.headBranch === undefined ? undefined : refOfBranch(filter.headBranch),
        "searchCriteria.targetRefName":
          filter.baseBranch === undefined ? undefined : refOfBranch(filter.baseBranch),
        "searchCriteria.minTime": byCloseTime ? filter.updatedSince : undefined,
        "searchCriteria.queryTimeRangeType": byCloseTime ? "closed" : undefined,
      },
      { repo },
    );
    const result: PullRequest[] = [];
    for (const item of found) {
      const ref: PrRef = { repo, number: item.pullRequestId };
      // The list shortens descriptions and may omit labels; read the pull request itself when it did.
      const partial =
        item.labels == null || (item.description ?? "").length >= LIST_DESCRIPTION_LIMIT;
      const full = partial ? await this.get(ref) : await this.complete(ref, item);
      if (filter.label === undefined || full.labels.includes(filter.label)) result.push(full);
    }
    return result;
  }

  async mergeability(pr: PrRef): Promise<Mergeability> {
    return mergeabilityOf(await this.wire(pr));
  }

  /** Line counts are not reported by the service, so they are null rather than zero. */
  async size(pr: PrRef): Promise<PrSize> {
    return { changedFiles: (await this.files(pr)).length, additions: null, deletions: null };
  }

  /** Files changed between the merge base and the newest iteration, or `truncated`. Patches are not included. */
  async files(pr: PrRef): Promise<ChangedFile[]> {
    const iteration = await this.latestIteration(pr);
    const files: ChangedFile[] = [];
    let skip = 0;
    for (let page = 0; page < 50; page += 1) {
      const changes = await this.ctx.client.json(
        iterationChangesSchema,
        "pull request changes",
        "GET",
        prSubPath(pr, `iterations/${String(iteration)}/changes`),
        { $top: 1000, $skip: skip },
        undefined,
        { repo: pr.repo },
      );
      for (const entry of changes.changeEntries) {
        const path = repoPath(entry.item?.path);
        if (path === null) continue;
        const previous = repoPath(entry.originalPath);
        files.push({
          path,
          status: changeStatusOf(entry.changeType ?? ""),
          ...(previous === null || previous === path ? {} : { previousPath: previous }),
        });
      }
      const next = changes.nextSkip ?? 0;
      if (next <= 0) return files;
      skip = next;
    }
    throw new HostError("truncated", "the pull request changes too many files to list whole");
  }

  /** Azure DevOps has no endpoint that returns a pull request as unified diff text; the host uses local git. */
  diff(pr: PrRef): Promise<string> {
    void pr;
    return Promise.reject(
      new HostError("unsupported", "Azure DevOps does not serve a pull request as a unified diff"),
    );
  }

  /** The id of the newest iteration (push) of a pull request. */
  async latestIteration(pr: PrRef): Promise<number> {
    return (await this.latestIterationHead(pr)).id;
  }

  /**
   * The newest iteration with the source commit the service records for it,
   * in lower case. The commit is left out when the iteration names none or
   * names something that is not a full commit id: it is never filled in from
   * the pull request.
   */
  async latestIterationHead(pr: PrRef): Promise<{ id: number; commit?: string }> {
    const iterations = await this.ctx.client.list(
      iterationSchema,
      "pull request iterations",
      prSubPath(pr, "iterations"),
      {},
      { repo: pr.repo },
    );
    const newest = iterations.reduce<(typeof iterations)[number] | undefined>(
      (best, next) => (best === undefined || next.id > best.id ? next : best),
      undefined,
    );
    if (newest === undefined) {
      throw new HostError("validation", "the pull request has no iterations");
    }
    const commit = newest.sourceRefCommit?.commitId.toLowerCase();
    return {
      id: newest.id,
      ...(commit !== undefined && isFullCommitId(commit) ? { commit } : {}),
    };
  }

  /** Labels on a pull request, read from the label endpoint. */
  async labels(pr: PrRef): Promise<string[]> {
    const labels = await this.ctx.client.list(
      labelSchema,
      "pull request labels",
      prSubPath(pr, "labels"),
      {},
      { repo: pr.repo },
    );
    return labelNamesOf(labels);
  }

  /** Head commit of a branch, or null when the branch does not exist. */
  async branchHead(repo: RepoRef, branch: string): Promise<Sha | null> {
    const name = refOfBranch(branch);
    const refs = await this.ctx.client.list(
      refSchema,
      "refs",
      `${repoApiPath(repo)}/refs`,
      // The filter is a prefix match, so the exact name is picked from the answer.
      { filter: name.slice("refs/".length), $top: REF_PAGE },
      { repo },
    );
    const match = refs.find((ref) => ref.name === name);
    if (match !== undefined) return match.objectId.toLowerCase();
    if (refs.length >= REF_PAGE) {
      throw new HostError("truncated", "too many refs share the branch name as a prefix");
    }
    return null;
  }

  private async complete(pr: PrRef, wire: WirePullRequest): Promise<PullRequest> {
    const labels = wire.labels == null ? await this.labels(pr) : labelNamesOf(wire.labels);
    const state = prStateOf(wire.status);
    const merged = state === "merged";
    const targetRepo = wire.repository?.id ?? "";
    // The id of the repository that has the name now, spelled as `stableId` spells it.
    const repoId = targetRepo.trim().toLowerCase();
    const forkRepo = wire.forkSource?.repository?.id ?? "";
    return {
      ref: repoId === "" ? pr : { ...pr, repo: { ...pr.repo, id: repoId } },
      hostId: String(wire.pullRequestId),
      state,
      draft: wire.isDraft === true,
      title: wire.title ?? "",
      body: wire.description ?? "",
      author: actorOf(wire.createdBy, this.ctx.loginSource),
      headBranch: branchOfRef(wire.sourceRefName),
      headSha: await this.headOf(pr, wire),
      headIsFork: wire.forkSource != null && (forkRepo === "" || forkRepo !== targetRepo),
      baseBranch: branchOfRef(wire.targetRefName),
      labels,
      requestedReviewers: (wire.reviewers ?? []).map((r) => actorOf(r, this.ctx.loginSource)),
      // The service records no "last updated" time; the close or creation time is the best it has.
      updatedAt: wire.closedDate ?? wire.creationDate,
      ...(merged && wire.closedDate != null ? { mergedAt: wire.closedDate } : {}),
      ...(merged && wire.lastMergeCommit != null
        ? { mergeCommit: wire.lastMergeCommit.commitId.toLowerCase() }
        : {}),
      url: `${repoWebUrl(this.ctx.instance, pr.repo)}/pullrequest/${String(pr.number)}`,
    };
  }

  /**
   * The head commit: the source commit of the service's last merge attempt,
   * which is the commit the completion guard compares against. When the
   * service has not attempted a merge yet, the source branch is read instead.
   */
  private async headOf(pr: PrRef, wire: WirePullRequest): Promise<Sha> {
    if (wire.lastMergeSourceCommit != null)
      return wire.lastMergeSourceCommit.commitId.toLowerCase();
    if (wire.forkSource == null) {
      const head = await this.branchHead(pr.repo, wire.sourceRefName);
      if (head !== null) return head;
    }
    throw new HostError("validation", "the pull request does not report a head commit");
  }
}

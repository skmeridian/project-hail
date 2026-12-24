import { HostError } from "../types.js";
import type { CheckRun, PrRef, RepoRef, Sha } from "../types.js";
import { POLICY_API_VERSION } from "./apiVersion.js";
import { latestStatuses, policyChecksOf, statusCheckOf } from "./checks.js";
import type { AdoContext } from "./context.js";
import type { AdoPullRequestReads } from "./prReads.js";
import { parseAdoSlug, prSubPath, projectApiPath, repoApiPath } from "./slug.js";
import {
  policyEvaluationSchema,
  pullRequestSchema,
  repositorySchema,
  statusSchema,
} from "./wire.js";
import type { WirePullRequest, WireStatus } from "./wire.js";

/**
 * Check results from the three places Azure DevOps keeps them: statuses on a
 * commit, statuses on a pull request, and branch policy evaluations (which is
 * where build validation lives). Policy evaluations and pull request statuses
 * belong to a pull request, not a commit, so `atCommit` includes them for
 * every open pull request whose head is that commit.
 */
export class AdoCheckReads {
  constructor(
    private readonly ctx: AdoContext,
    private readonly prs: AdoPullRequestReads,
  ) {}

  async atCommit(repo: RepoRef, sha: Sha): Promise<CheckRun[]> {
    const wanted = sha.toLowerCase();
    const commitStatuses = await this.ctx.client.listPaged(
      statusSchema,
      "commit statuses",
      `${repoApiPath(repo)}/commits/${encodeURIComponent(wanted)}/statuses`,
      { latestOnly: true },
      { repo, topParam: "top", skipParam: "skip" },
    );
    const open = await this.ctx.client.listPaged(
      pullRequestSchema,
      "pull request list",
      `${repoApiPath(repo)}/pullrequests`,
      { "searchCriteria.status": "active" },
      { repo },
    );
    const statuses: { status: WireStatus; source: string }[] = commitStatuses.map((status) => ({
      status,
      source: "commit-status",
    }));
    const policies: CheckRun[] = [];
    for (const wire of open) {
      if (wire.lastMergeSourceCommit?.commitId.toLowerCase() !== wanted) continue;
      const pr: PrRef = { repo, number: wire.pullRequestId };
      for (const status of await this.prStatuses(pr))
        statuses.push({ status, source: "pr-status" });
      policies.push(...(await this.policyChecks(pr, wire)));
    }
    // One result per name across commit and pull request statuses: the newest posting wins.
    const newest = latestStatuses(statuses.map((s) => s.status));
    const checks = newest.map((status) =>
      statusCheckOf(status, statuses.find((s) => s.status === status)?.source ?? "commit-status"),
    );
    return [...checks, ...policies];
  }

  /**
   * Checks that belong to one pull request: its statuses and its branch
   * policy evaluations. They describe the pull request as it is now, so the
   * caller must have confirmed the head it is deciding on.
   */
  async forPullRequest(pr: PrRef): Promise<CheckRun[]> {
    const statuses = latestStatuses(await this.prStatuses(pr));
    const policies = await this.policyChecks(pr, await this.prs.wire(pr));
    return [...statuses.map((s) => statusCheckOf(s, "pr-status")), ...policies];
  }

  /** Pull request statuses that apply to the newest iteration; a status pinned to an older push is stale and dropped. */
  private async prStatuses(pr: PrRef): Promise<WireStatus[]> {
    const all = await this.ctx.client.list(
      statusSchema,
      "pull request statuses",
      prSubPath(pr, "statuses"),
      {},
      { repo: pr.repo },
    );
    if (!all.some((status) => status.iterationId != null)) return all;
    const latest = await this.prs.latestIteration(pr);
    return all.filter((status) => status.iterationId == null || status.iterationId === latest);
  }

  private async policyChecks(pr: PrRef, wire: WirePullRequest): Promise<CheckRun[]> {
    const address = parseAdoSlug(pr.repo.slug);
    const projectId = wire.repository?.project?.id ?? (await this.projectId(pr.repo));
    const evaluations = await this.ctx.client.listPaged(
      policyEvaluationSchema,
      "policy evaluations",
      `${projectApiPath(address)}/policy/evaluations`,
      { artifactId: `vstfs:///CodeReview/CodeReviewId/${projectId}/${String(pr.number)}` },
      { repo: pr.repo, apiVersion: POLICY_API_VERSION },
    );
    return policyChecksOf(evaluations);
  }

  private async projectId(repo: RepoRef): Promise<string> {
    const repository = await this.ctx.client.json(
      repositorySchema,
      "repository",
      "GET",
      repoApiPath(repo),
      {},
      undefined,
      { repo },
    );
    if (repository.project.id === "") {
      throw new HostError("validation", "the repository does not report its project id");
    }
    return repository.project.id;
  }
}

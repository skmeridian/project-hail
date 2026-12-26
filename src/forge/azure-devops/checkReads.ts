import { HostError } from "../types.js";
import type { CheckRun, PrRef, RepoRef, Sha } from "../types.js";
import { isFullCommitId } from "../../util/commitId.js";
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

/** A status with where it was read and, when that is established, the commit it is for. */
interface Placed {
  readonly status: WireStatus;
  readonly source: string;
  readonly headSha?: string;
}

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
    // A branch or tag name here would make "the commit the statuses are for" a guess.
    if (!isFullCommitId(wanted)) throw new HostError("validation", "not a commit id");
    const commitStatuses = await this.ctx.client.listPaged(
      statusSchema,
      "commit statuses",
      `${repoApiPath(repo)}/commits/${encodeURIComponent(wanted)}/statuses`,
      // Every posting, not `latestOnly`: the service groups "latest" by name alone, so a
      // status posted under a known name by another account would hide the real one.
      {},
      { repo, topParam: "top", skipParam: "skip" },
    );
    const open = await this.ctx.client.listPaged(
      pullRequestSchema,
      "pull request list",
      `${repoApiPath(repo)}/pullrequests`,
      { "searchCriteria.status": "active" },
      { repo },
    );
    // The route is addressed by the full commit id checked above, never by a
    // ref, so a commit status read through it is for exactly that commit.
    const statuses: Placed[] = commitStatuses.map((status) => ({
      status,
      source: "commit-status",
      headSha: wanted,
    }));
    const policies: CheckRun[] = [];
    for (const wire of open) {
      if (wire.lastMergeSourceCommit?.commitId.toLowerCase() !== wanted) continue;
      const pr: PrRef = { repo, number: wire.pullRequestId };
      statuses.push(...(await this.prStatuses(pr)));
      policies.push(...(await this.policyChecks(pr, wire)));
    }
    return [...this.newestChecks(statuses), ...policies];
  }

  /** One result per producer and name across commit and pull request statuses: the newest posting wins. */
  private newestChecks(statuses: readonly Placed[]): CheckRun[] {
    return latestStatuses(statuses.map((s) => s.status)).map((status) => {
      const placed = statuses.find((s) => s.status === status);
      return statusCheckOf(status, placed?.source ?? "commit-status", placed?.headSha);
    });
  }

  /**
   * Checks that belong to one pull request: its statuses and its branch
   * policy evaluations. They describe the pull request as it is now, so the
   * caller must have confirmed the head it is deciding on.
   */
  async forPullRequest(pr: PrRef): Promise<CheckRun[]> {
    const statuses = this.newestChecks(await this.prStatuses(pr));
    const policies = await this.policyChecks(pr, await this.prs.wire(pr));
    return [...statuses, ...policies];
  }

  /**
   * Pull request statuses that apply to the newest iteration; a status pinned
   * to an older push is stale and dropped. A status that names the newest
   * iteration is for that iteration's source commit. A status that names no
   * iteration is about the pull request as a whole and gets no commit, so it
   * is never a current result for a head.
   */
  private async prStatuses(pr: PrRef): Promise<Placed[]> {
    const all = await this.ctx.client.list(
      statusSchema,
      "pull request statuses",
      prSubPath(pr, "statuses"),
      {},
      { repo: pr.repo },
    );
    const source = "pr-status";
    if (!all.some((status) => status.iterationId != null)) {
      return all.map((status) => ({ status, source }));
    }
    const latest = await this.prs.latestIterationHead(pr);
    return all
      .filter((status) => status.iterationId == null || status.iterationId === latest.id)
      .map((status) => ({
        status,
        source,
        ...(status.iterationId == null || latest.commit === undefined
          ? {}
          : { headSha: latest.commit }),
      }));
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

import { HostError } from "../types.js";
import type { PrRef, RepoRef, Sha, WebTarget } from "../types.js";
import { repoWebUrl } from "./context.js";
import type { AdoContext } from "./context.js";
import type { AdoPullRequestReads } from "./prReads.js";
import { branchOfRef, repoApiPath } from "./slug.js";
import { repositorySchema } from "./wire.js";

/** Repository facts and URL building for Azure Repos. */
export class AdoRepoReads {
  constructor(
    private readonly ctx: AdoContext,
    private readonly prs: AdoPullRequestReads,
  ) {}

  async defaultBranch(repo: RepoRef): Promise<string> {
    const repository = await this.ctx.client.json(
      repositorySchema,
      "repository",
      "GET",
      repoApiPath(repo),
      {},
      undefined,
      { repo },
    );
    const ref = repository.defaultBranch ?? "";
    if (ref === "") throw new HostError("validation", "the repository has no default branch");
    return branchOfRef(ref);
  }

  branchHead(repo: RepoRef, branch: string): Promise<Sha | null> {
    return this.prs.branchHead(repo, branch);
  }

  /** HTTPS clone URL with no credentials in it. */
  cloneUrl(repo: RepoRef): string {
    return repoWebUrl(this.ctx.instance, repo);
  }

  /** Null: the source branch itself is fetched, because the service publishes only the merge result as a ref. */
  prHeadRefspec(pr: PrRef): string | null {
    void pr;
    return null;
  }

  webUrl(target: WebTarget): string {
    const base = repoWebUrl(this.ctx.instance, target.repo);
    switch (target.kind) {
      case "repo":
        return base;
      case "commit":
        return `${base}/commit/${encodeURIComponent(target.sha)}`;
      case "pr":
        return `${base}/pullrequest/${String(target.number)}`;
      case "issue":
        throw new HostError(
          "unsupported",
          "Azure Repos has no issues; work items are not addressed",
        );
    }
  }
}

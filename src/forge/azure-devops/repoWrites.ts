import { z } from "zod";

import { HostError, isHostError } from "../types.js";
import type { PrRef, RepoRef, Sha, Target } from "../types.js";
import type { AdoContext } from "./context.js";
import { stillAt } from "../branchTip.js";
import { prOfTarget } from "./conversationReads.js";
import type { AdoPullRequestReads } from "./prReads.js";
import { prSubPath, refOfBranch, repoApiPath } from "./slug.js";
import { iterationSchema, labelSchema, listOf, statusSchema } from "./wire.js";

const ZERO_SHA = "0".repeat(40);

const refUpdateSchema = z.object({
  success: z.boolean().nullish(),
  updateStatus: z.string().nullish(),
});

/** A status Hail publishes on a pull request. */
export interface PublishedStatus {
  /** Status name, for example `review` or `gate`. */
  readonly name: string;
  /** Status genre; together with the name it identifies the status. Defaults to `hail`. */
  readonly genre?: string;
  readonly state: "pending" | "succeeded" | "failed" | "error" | "notApplicable";
  readonly description: string;
  readonly targetUrl?: string;
  /** The status is published only if the newest iteration's source commit is this commit. */
  readonly expectedHead: Sha;
}

/**
 * Label, branch and status writes. Each is check-then-act: the current state
 * is read first and only the difference is written.
 */
export class AdoRepoWrites {
  constructor(
    private readonly ctx: AdoContext,
    private readonly prs: AdoPullRequestReads,
  ) {}

  /** Adds the labels that are missing. */
  async addLabels(target: Target, labels: readonly string[]): Promise<void> {
    const pr = prOfTarget(target);
    const present = new Set(await this.prs.labels(pr));
    for (const name of new Set(labels)) {
      if (present.has(name)) continue;
      await this.ctx.client.json(
        labelSchema,
        "label",
        "POST",
        prSubPath(pr, "labels"),
        {},
        { name },
        {
          repo: pr.repo,
        },
      );
    }
  }

  /** Removes the labels that are present. A label that vanished in between is not an error. */
  async removeLabels(target: Target, labels: readonly string[]): Promise<void> {
    const pr = prOfTarget(target);
    const present = new Set(await this.prs.labels(pr));
    for (const name of new Set(labels)) {
      if (!present.has(name)) continue;
      try {
        await this.ctx.client.send(
          "DELETE",
          prSubPath(pr, `labels/${encodeURIComponent(name)}`),
          {},
          undefined,
          { repo: pr.repo },
        );
      } catch (err) {
        if (!isHostError(err, "not_found")) throw err;
      }
    }
  }

  /** Azure DevOps creates a label the first time it is put on a pull request; there is nothing to prepare. */
  ensureLabel(): Promise<"exists" | "created"> {
    return Promise.resolve("exists");
  }

  /**
   * Deletes a branch by updating its ref from the expected commit to the zero
   * id, so a branch that moved is not deleted. A branch that
   * is already gone is not an error. The caller has checked that no open
   * pull request targets it.
   */
  async deleteBranch(repo: RepoRef, branch: string, expectedHead: Sha): Promise<void> {
    const head = expectedHead.toLowerCase();
    if (!(await stillAt(() => this.prs.branchHead(repo, branch), head))) return;
    const result = await this.ctx.client.json(
      listOf(refUpdateSchema),
      "ref update",
      "POST",
      `${repoApiPath(repo)}/refs`,
      {},
      [{ name: refOfBranch(branch), oldObjectId: head, newObjectId: ZERO_SHA }],
      { repo },
    );
    const update = result.value[0];
    if (update?.success !== true) {
      const reason = /^[A-Za-z]{1,40}$/u.test(update?.updateStatus ?? "")
        ? update?.updateStatus
        : "unknown";
      throw new HostError(
        "conflict",
        `the service refused to delete the branch (${String(reason)})`,
      );
    }
  }

  /**
   * Publishes a status on the newest iteration of a pull request, only if
   * that iteration's source commit is `expectedHead`. Because the status is
   * tied to the iteration, a later push leaves it behind as stale instead of
   * letting it vouch for a commit it never saw.
   */
  async publishStatus(pr: PrRef, status: PublishedStatus): Promise<void> {
    const iterations = await this.ctx.client.list(
      iterationSchema,
      "pull request iterations",
      prSubPath(pr, "iterations"),
      {},
      { repo: pr.repo },
    );
    const latest = [...iterations].sort((a, b) => b.id - a.id)[0];
    if (latest === undefined)
      throw new HostError("validation", "the pull request has no iterations");
    if (latest.sourceRefCommit?.commitId.toLowerCase() !== status.expectedHead.toLowerCase()) {
      throw new HostError(
        "head_moved",
        "the pull request head is not the commit the status describes",
      );
    }
    await this.ctx.client.json(
      statusSchema,
      "pull request status",
      "POST",
      prSubPath(pr, "statuses"),
      {},
      {
        state: status.state,
        description: status.description,
        context: { name: status.name, genre: status.genre ?? "hail" },
        iterationId: latest.id,
        ...(status.targetUrl === undefined ? {} : { targetUrl: status.targetUrl }),
      },
      { repo: pr.repo },
    );
  }
}

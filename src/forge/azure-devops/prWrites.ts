import { HostError, isHostError } from "../types.js";
import type { MergeMethod, MergeOptions, PrRef, PullRequest, RepoRef, Sha } from "../types.js";
import type { AdoContext } from "./context.js";
import type { AdoPullRequestReads } from "./prReads.js";
import { prApiPath, refOfBranch, repoApiPath } from "./slug.js";
import { pullRequestSchema } from "./wire.js";
import type { WirePullRequest } from "./wire.js";
import { readAccepted, unconfirmed } from "../accepted.js";

/** The service's name for each merge method. `merge` is a two-parent merge that leaves the source branch unchanged. */
export const MERGE_STRATEGY: Readonly<Record<MergeMethod, string>> = {
  squash: "squash",
  merge: "noFastForward",
  rebase: "rebase",
};

/** The identity id that clears auto-complete. */
const NO_IDENTITY = "00000000-0000-0000-0000-000000000000";

/** How long and how often a queued completion is re-read before the call gives up as `transient`. */
export interface CompletionPolling {
  readonly attempts: number;
  readonly intervalMs: number;
}

const DEFAULT_POLLING: CompletionPolling = { attempts: 5, intervalMs: 2000 };

/** Options for {@link AdoPullRequestWrites.armAutoComplete}. */
export interface AutoCompleteOptions {
  readonly method: MergeMethod;
  /** Auto-complete is armed only if the head is still this commit. */
  readonly expectedHead: Sha;
  readonly deleteBranch?: boolean;
}

/**
 * Pull request writes. The merge is the most guarded: the head is re-read
 * immediately before, the completion request names the commit it was decided
 * on, and the outcome is established by reading the pull request back, never
 * by trusting or retrying an ambiguous answer.
 */
export class AdoPullRequestWrites {
  private readonly polling: CompletionPolling;

  constructor(
    private readonly ctx: AdoContext,
    private readonly reads: AdoPullRequestReads,
    /** The identity id of the bot account; auto-complete is set in its name. */
    private readonly botId: string,
    private readonly sleep: (ms: number) => Promise<void>,
    polling: Partial<CompletionPolling> = {},
  ) {
    this.polling = { ...DEFAULT_POLLING, ...polling };
  }

  async create(
    repo: RepoRef,
    input: { head: string; base: string; title: string; body: string; draft?: boolean },
  ): Promise<PullRequest> {
    const created = await this.ctx.client.json(
      pullRequestSchema,
      "pull request",
      "POST",
      `${repoApiPath(repo)}/pullrequests`,
      {},
      {
        sourceRefName: refOfBranch(input.head),
        targetRefName: refOfBranch(input.base),
        title: input.title,
        description: input.body,
        ...(input.draft === undefined ? {} : { isDraft: input.draft }),
      },
      { repo },
    );
    return this.reads.get({ repo, number: created.pullRequestId });
  }

  async update(
    pr: PrRef,
    patch: { title?: string; body?: string; baseBranch?: string },
  ): Promise<void> {
    const body = {
      ...(patch.title === undefined ? {} : { title: patch.title }),
      ...(patch.body === undefined ? {} : { description: patch.body }),
      ...(patch.baseBranch === undefined ? {} : { targetRefName: refOfBranch(patch.baseBranch) }),
    };
    if (Object.keys(body).length === 0) return;
    const updated = await this.patch(pr, body);
    // The service documents that it may silently ignore a property it does not accept.
    if (patch.baseBranch !== undefined && updated.targetRefName !== refOfBranch(patch.baseBranch)) {
      throw new HostError("unsupported", "the service did not retarget the pull request");
    }
  }

  /**
   * Sets the draft flag and confirms it from the answer. The reference does
   * not list the flag among the updatable properties and says unlisted ones
   * may be ignored, so an unchanged flag is reported as `unsupported`.
   */
  async setDraft(pr: PrRef, draft: boolean): Promise<void> {
    const current = await this.reads.wire(pr);
    if ((current.isDraft === true) === draft) return;
    const updated = await this.patch(pr, { isDraft: draft });
    if ((updated.isDraft === true) !== draft) {
      throw new HostError("unsupported", "the service did not change the draft flag");
    }
  }

  /**
   * Completes the pull request only if its head is still `expectedHead`.
   *
   * 1. Read the pull request. Already completed at that head: return (a
   *    repeated job is harmless). Not open, or a different head: refuse.
   * 2. Ask for completion, naming `lastMergeSourceCommit` so the service can
   *    refuse a stale request as well.
   * 3. Read back until the pull request is completed, refused, or still
   *    queued after the polling budget (then `transient`, and the retry starts
   *    again at step 1). A read that fails here is `transient` too.
   */
  async merge(pr: PrRef, options: MergeOptions): Promise<{ mergeCommit?: Sha }> {
    const expected = options.expectedHead.toLowerCase();
    const before = await this.reads.wire(pr);
    const done = completedAt(before, expected);
    if (done !== null) return done;
    assertOpenAt(before, expected);

    let after: WirePullRequest;
    try {
      after = await this.patch(pr, {
        status: "completed",
        lastMergeSourceCommit: { commitId: expected },
        completionOptions: completionOptions(options.method, options.deleteBranch),
      });
    } catch (err) {
      if (!isHostError(err, "conflict") && !isHostError(err, "validation")) throw err;
      // Without a status it is no answer of the service: the answer came and could not be read.
      if (err.status === undefined) throw unconfirmed(err);
      // A refusal is explained by reading: a moved head is `head_moved`, anything else is policy.
      const now = await this.reads.wire(pr);
      const raced = completedAt(now, expected);
      if (raced !== null) return raced;
      assertOpenAt(now, expected);
      throw new HostError(
        "not_mergeable",
        "the service refused to complete the pull request",
        err.status,
        {
          cause: err,
        },
      );
    }

    for (let attempt = 0; ; attempt += 1) {
      const result = completedAt(after, expected);
      if (result !== null) return result;
      assertOpenAt(after, expected);
      assertNotRefused(after);
      if (attempt >= this.polling.attempts) {
        throw new HostError("transient", "the pull request completion is still queued");
      }
      await this.sleep(this.polling.intervalMs);
      after = await readAccepted(() => this.reads.wire(pr));
    }
  }

  /**
   * Arms the service's auto-complete in the bot's name, only if the head is
   * still `expectedHead`. The service then completes the pull request itself
   * once every blocking policy passes. The head check is made by the adapter
   * immediately before the request; the service does not guard this call.
   */
  async armAutoComplete(pr: PrRef, options: AutoCompleteOptions): Promise<void> {
    const expected = options.expectedHead.toLowerCase();
    assertOpenAt(await this.reads.wire(pr), expected);
    const updated = await this.patch(pr, {
      autoCompleteSetBy: { id: this.botId },
      completionOptions: completionOptions(options.method, options.deleteBranch),
    });
    if (updated.autoCompleteSetBy?.id == null) {
      throw new HostError("unsupported", "the service did not arm auto-complete");
    }
  }

  /** Clears auto-complete. Harmless when it is not armed or the pull request is no longer open. */
  async disarmAutoComplete(pr: PrRef): Promise<void> {
    const current = await this.reads.wire(pr);
    if (current.status !== "active" || current.autoCompleteSetBy?.id == null) return;
    await this.patch(pr, { autoCompleteSetBy: { id: NO_IDENTITY } });
  }

  private patch(pr: PrRef, body: Record<string, unknown>): Promise<WirePullRequest> {
    return this.ctx.client.json(
      pullRequestSchema,
      "pull request",
      "PATCH",
      prApiPath(pr),
      {},
      body,
      {
        repo: pr.repo,
      },
    );
  }
}

function completionOptions(
  method: MergeMethod,
  deleteBranch: boolean | undefined,
): Record<string, unknown> {
  return { mergeStrategy: MERGE_STRATEGY[method], deleteSourceBranch: deleteBranch === true };
}

function headOf(pr: WirePullRequest): string | null {
  return pr.lastMergeSourceCommit?.commitId.toLowerCase() ?? null;
}

/** The merge result when the pull request is completed at the expected head, else null. */
function completedAt(pr: WirePullRequest, expected: string): { mergeCommit?: Sha } | null {
  if (pr.status !== "completed") return null;
  if (headOf(pr) !== expected) {
    throw new HostError("head_moved", "the pull request was completed at a different commit");
  }
  const commit = pr.lastMergeCommit?.commitId.toLowerCase();
  return commit === undefined ? {} : { mergeCommit: commit };
}

function assertOpenAt(pr: WirePullRequest, expected: string): void {
  if (pr.status === "completed") return;
  if (pr.status !== "active") {
    throw new HostError("not_mergeable", "the pull request is not open");
  }
  // An unreported head is treated as moved: the decision cannot be tied to it.
  if (headOf(pr) !== expected) {
    throw new HostError(
      "head_moved",
      "the pull request head is not the commit that was decided on",
    );
  }
}

function assertNotRefused(pr: WirePullRequest): void {
  switch (pr.mergeStatus) {
    case "conflicts":
      throw new HostError("conflict", "the pull request conflicts with its target branch");
    case "rejectedByPolicy":
      throw new HostError("not_mergeable", "a branch policy rejected the completion");
    case "failure":
      throw new HostError("not_mergeable", "the service could not merge the pull request");
    default:
  }
}

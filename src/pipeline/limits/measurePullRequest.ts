import { classifyError } from "../../core/types.js";
import type { Logger, RetryClass } from "../../core/types.js";
import { HostError } from "../../forge/types.js";
import type { LoopQuestion } from "../handlers/deps.js";
import type { ChangeSource, CheckoutFacts } from "./changeSource.js";
import { measureChange } from "./measure.js";
import type { MeasuredPull, SizeExclusions, UnmeasuredSize } from "./sizeTypes.js";

/** Failures that are not about this change: the worker must see them as they are. */
const PASS_ON: readonly RetryClass[] = [
  "rate-limited",
  "paused",
  "superseded",
  "replan",
  "lease-lost",
];

function rethrowUnlessUnreadable(error: unknown): void {
  if (PASS_ON.includes(classifyError(error).retryClass)) throw error;
}

const NO_TOTALS = { changedLines: null, files: null } as const;

/**
 * Measures a pull request for the size limits.
 *
 * The forge says which files changed and how large the change is; the host's
 * own checkout says how many lines each file changed, how long it is and
 * what the base branch excuses. The two must name the same files.
 *
 * Invariants:
 * - The figures are about `question.headSha` or there are none: the pull
 *   request is read last, and a head that moved throws `head_moved`, so the
 *   job is planned again.
 * - A change that cannot be read whole is `unmeasured`, never a smaller
 *   change. That covers a truncated or unreadable file list, an unreadable
 *   checkout, and a file the forge lists that the checkout does not have.
 * - A file only the checkout reports is counted, not dropped.
 * - The forge's totals travel with an unmeasured answer only when its file
 *   list was the part that failed: a list too long to read says something
 *   about the change, a git failure does not.
 * - A rate limit is passed on, so the job waits for the reset.
 */
export async function measurePullRequest(
  source: ChangeSource,
  question: LoopQuestion,
  exclusions: SizeExclusions,
  log: Pick<Logger, "event">,
): Promise<MeasuredPull | UnmeasuredSize> {
  const { threadKey, headSha } = question;
  const unmeasured = (
    reason: UnmeasuredSize["unmeasured"],
    totals: UnmeasuredSize["totals"] = NO_TOTALS,
  ): UnmeasuredSize => {
    log.event("limit.unmeasured", { threadKey, head: headSha, reason });
    return { unmeasured: reason, totals };
  };

  const size = await source.size(threadKey);
  let listed: readonly { readonly path: string }[] | null = null;
  let truncated = false;
  try {
    listed = await source.files(threadKey);
  } catch (error) {
    rethrowUnlessUnreadable(error);
    truncated = error instanceof HostError && error.kind === "truncated";
  }
  const pull = await source.pull(threadKey);
  if (pull.headSha !== headSha) {
    throw new HostError("head_moved", "the head moved while the change was measured");
  }
  // Fewer files than the forge itself counts is a truncated list that did not say so.
  if (listed !== null && listed.length < size.changedFiles) {
    listed = null;
    truncated = true;
  }
  if (listed === null) {
    const { additions, deletions, changedFiles } = size;
    const known = additions !== null && deletions !== null;
    return unmeasured(truncated ? "file-list-truncated" : "file-list-unreadable", {
      changedLines: known ? additions + deletions : null,
      files: changedFiles,
    });
  }

  let facts: CheckoutFacts;
  try {
    facts = await source.checkout({ threadKey, pull, headSha, lockfiles: exclusions.lockfiles });
  } catch (error) {
    rethrowUnlessUnreadable(error);
    return unmeasured("checkout-unreadable");
  }
  // One side may pair a rename that the other lists as a removed and an added file.
  const inCheckout = new Set(facts.files.flatMap((file) => [file.path, file.oldPath ?? file.path]));
  if (listed.some((file) => !inCheckout.has(file.path))) return unmeasured("sources-disagree");
  const pr = measureChange(facts.files, exclusions, facts.tree);
  return { baseBranch: pull.baseBranch, baseSha: facts.baseSha, pr };
}

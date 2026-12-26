/** Whether a pull request lacks commits of its base: one read for every step that asks. */
import type { CodeHost, Mergeability, PullRequest } from "../../forge/types.js";
import { attempt } from "./gateFacts.js";

/**
 * What the code host says about merging, with what a merge that needs an
 * up-to-date branch (`needed`) has to know besides: whether the base uses a
 * merge queue, and `behindBase` where the host left it out, as GitHub does
 * for every branch it does not call BEHIND.
 *
 * Invariants: the gate and the step that updates the branch both read it
 * here, so one never asks for an update the other does not see. The look-up
 * is about the head of `pull`, the one judged. A look-up that failed leaves
 * its answer out, which is never "up to date".
 */
export async function readMergeability(
  host: Pick<CodeHost, "prs" | "mergeQueue">,
  pull: PullRequest,
  needed: boolean,
): Promise<Mergeability> {
  const said = await host.prs.mergeability(pull.ref);
  // A conflict, or one that is still being computed, is decided first.
  if (!needed || said.behindBase === false || said.conflicts !== "none") return said;
  const queue = await attempt(
    async () => (await host.mergeQueue?.enabledFor(pull.ref.repo, pull.baseBranch)) ?? false,
  );
  // Not known whether an update is wanted, so nobody may act on "behind" yet.
  if (!queue.ok) {
    const { behindBase, ...rest } = said;
    return behindBase === undefined ? said : rest;
  }
  if (queue.value) return { ...said, baseHasQueue: true };
  if (said.behindBase !== undefined) return said;
  const behind = await attempt(async () => host.prs.behindBase?.(pull));
  return behind.ok && behind.value !== undefined ? { ...said, behindBase: behind.value } : said;
}

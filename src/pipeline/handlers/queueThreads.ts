/** Whether a review thread holds a pull request that is already in the merge queue. */
import { idListed } from "../../authz/roles.js";
import type { Comment, PullRequest } from "../../forge/types.js";
import type { SettledReplyInput, VerifiedFixInput } from "../gate/inputs.js";
import { blockingThreads, namedFix } from "../gate/threadAnswers.js";
import { readable } from "../types.js";
import type { KeptRoles } from "./accountRole.js";
import { readActivity } from "./externalChain.js";
import type { MergeJob } from "./mergeRun.js";
import { isSettledReply, openRemarksOf } from "./threadRecord.js";
import { readObjections } from "./threadVoices.js";
import { isFixRecorded } from "./verifiedFix.js";

/**
 * Whether any review thread holds the merge now, by the rule of the gate
 * (`blockingThreads`): one that is open, one with an objection after Hail's
 * answer, or one whose answer a reviewer's remark ended.
 *
 * Invariants:
 * - Every read that fails throws, so the caller reads again and never takes
 *   the threads for settled.
 * - An answer of Hail's counts here by its record alone. The gate passed this
 *   very head before the entry was made, so it judged then whether the head
 *   contains the answered commit, and that cannot change for one head.
 */
export async function threadsHoldNow(
  { deps, scope, threadKey }: MergeJob,
  pull: PullRequest,
  comments: Comment[],
  kept: KeptRoles,
): Promise<boolean> {
  const { host, repo } = scope;
  const threads = await host.threads.list(scope.pr);
  if (threads.some(({ resolved }) => !resolved)) return true;
  const talked = threads.filter(({ replies }) => replies.length > 0);
  const at = "contained" as const;
  const settledReplies: SettledReplyInput[] = [];
  const verifiedFixes: VerifiedFixInput[] = [];
  const selfIds = deps.self(repo.forgeId).accountIds.filter((id) => id !== "");
  const [botId = null] = selfIds;
  for (const { id: thread, replies } of talked) {
    for (const { id: reply, author, body } of replies) {
      if (botId === null || author?.id !== botId) continue;
      if (reply !== undefined && (await isSettledReply(deps, scope, threadKey, { thread, reply })))
        settledReplies.push({ thread, reply, at });
      const sha = namedFix(body);
      if (sha !== null && (await isFixRecorded(deps, scope, threadKey, { thread, sha })))
        verifiedFixes.push({ thread, sha, at });
    }
  }
  const trustedIds = deps.facts.trustedIds(repo);
  const objections = await readObjections(deps, scope, talked, trustedIds, kept);
  const { externalReviewerIds } = scope.settings;
  const remarked = talked.some(({ replies }) =>
    replies.some(({ author }) => idListed(author?.id ?? "", externalReviewerIds)),
  );
  const chain = remarked && deps.stages(repo).external !== "off" ? deps.externalReview(repo) : null;
  const openRemarks =
    chain === null
      ? []
      : openRemarksOf(
          talked,
          chain,
          readable(await readActivity(deps, host, pull, threadKey, Promise.resolve(comments))),
        );
  const by = { botId, trustedIds, bots: deps.facts.bots(repo), settledReplies, verifiedFixes };
  const { open, silent } = blockingThreads(threads, { ...by, objections, openRemarks }, true);
  return open.length + silent.length > 0;
}

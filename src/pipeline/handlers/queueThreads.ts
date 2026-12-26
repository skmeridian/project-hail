/** Whether a review thread holds a pull request that is already in the merge queue. */
import { idListed } from "../../authz/roles.js";
import type { Comment, PullRequest, ReviewThread } from "../../forge/types.js";
import type { SettledReplyInput, VerifiedFixInput } from "../gate/inputs.js";
import { blockingThreads, namedFix } from "../gate/threadAnswers.js";
import { readable } from "../types.js";
import type { KeptRoles } from "./accountRole.js";
import { readActivity } from "./externalChain.js";
import type { MergeJob } from "./mergeRun.js";
import { mayPassThreads, strangersThreads } from "./threadAccess.js";
import { isSettledReply, openRemarksOf } from "./threadRecord.js";
import { readObjections, takesPart } from "./threadVoices.js";
import { isFixRecorded } from "./verifiedFix.js";

/**
 * `held` when any review thread takes the entry out now: one the gate would not
 * pass (`blockingThreads`), because it is open, has an objection after Hail's
 * answer, or had its answer ended by a reviewer's remark. Otherwise the open
 * threads of strangers, which people are told about.
 *
 * Invariants:
 * - Not a thread in which only known strangers and Hail take part
 *   (`takesPart`). Otherwise any stranger could take a pull request out of the
 *   queue. A thread left out for that reason is logged. When the
 *   gate does not pass over it, the entry was made before it was opened.
 * - A thread the gate itself passes over (`strangersThreads`) never takes the
 *   entry out, or the gate would queue the pull request again at once. Such a
 *   thread can have a bot's reply. The rules of the code host are read only then.
 * - Every read that fails throws, so the caller reads again and never takes
 *   the threads for settled.
 * - An answer of Hail's counts here by its record alone. The gate passed this
 *   very head before the entry was made, so it judged then whether the head
 *   contains the answered commit, and that cannot change for one head.
 */
export async function threadsHoldNow(
  { deps, ctx, scope, threadKey, head }: MergeJob,
  pull: PullRequest,
  comments: Comment[],
  kept: KeptRoles,
): Promise<"held" | readonly ReviewThread[]> {
  const { host, repo } = scope;
  const threads = await host.threads.list(scope.pr);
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
  const objections = await readObjections(deps, scope, threadKey, talked, trustedIds, kept);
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
  const blocking = [...open, ...silent];
  const strangers = await strangersThreads(deps, scope, blocking, kept);
  let gatePasses: boolean | undefined;
  let passed = 0;
  for (const thread of blocking) {
    if (await takesPart(deps, scope, threadKey, thread, kept)) {
      if (!strangers.includes(thread)) return "held";
      gatePasses ??= mayPassThreads(scope, (await deps.facts.checks(pull, readable([]))).hostRules);
      if (!gatePasses) return "held";
    }
    passed += 1;
  }
  if (passed > 0) ctx.log.event("merge.queue.threads-passed-over", { head, threads: passed });
  return strangers.filter(({ resolved }) => !resolved);
}

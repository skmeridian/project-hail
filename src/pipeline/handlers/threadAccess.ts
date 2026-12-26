/** Which open review threads the merge passes over, because of who opened them and who replied. */
import { idListed, isBotIdentity } from "../../authz/roles.js";
import type { Actor, ReviewThread } from "../../forge/types.js";
import type { ChecksInput } from "../gate/inputs.js";
import { countsUnread, requestCounts } from "../gate/changeRequests.js";
import { accountRole } from "./accountRole.js";
import type { KeptRoles } from "./accountRole.js";
import { accountOf } from "./common.js";
import type { Scope } from "./common.js";
import type { HandlerDeps } from "./deps.js";

/**
 * Whether any thread may be passed over here. Not when every person's review
 * blocks by configuration, when the code host has a rule that every
 * conversation is resolved, or when Hail does not know whether it has. Without
 * this the merge could go around that rule, because the code host may let
 * Hail's account past it. Pure.
 */
export function mayPassThreads(
  { settings }: Pick<Scope, "settings">,
  rules: ChecksInput["hostRules"],
): boolean {
  return (
    settings.requestsFrom !== "everyone" && rules.state === "read" && rules.conversations === false
  );
}

/** What one account's comment does to a thread. `failure`: it counts only because a read failed that may pass. */
type Weight = { readonly counts: boolean; readonly failure?: Error };

/**
 * Those of `threads` that the merge passes over, by the access of who opened
 * them and who replied, read now.
 *
 * Invariants:
 * - Every account is judged by its id, by the rule for requests for changes
 *   (`requestCounts`) and under the same setting. What a comment says is not looked at.
 * - A thread is passed over only when Hail KNOWS that a person opened it who
 *   cannot write and has no role. One by Hail, by a configured external
 *   reviewer, by any other bot, by an account without an id or one the code
 *   host does not call a person, or by one whose access could not be read,
 *   counts.
 * - A reply by a person who counts, or by a configured external reviewer,
 *   makes the thread count. So does one by an account that is gone.
 * - A read that failed and may pass throws, so the caller reads again, unless
 *   another of the threads counts for certain.
 *
 * @param kept For a regular look at the merge queue: which entry it is about.
 */
export async function strangersThreads(
  deps: HandlerDeps,
  scope: Scope,
  threads: readonly ReviewThread[],
  kept?: KeptRoles,
): Promise<readonly ReviewThread[]> {
  const { requestsFrom: from, externalReviewerIds, authz } = scope.settings;
  if (from === "everyone") return [];
  const selfIds = deps.self(scope.repo.forgeId).accountIds;
  const isBot = (actor: Actor): boolean =>
    actor.isBot === true || isBotIdentity(accountOf(actor), authz.sources);

  const weigh = async (actor: Actor, { id: reviewId }: ReviewThread): Promise<Weight> => {
    const { failure, ...read } = await accountRole(deps, scope, { actor, reviewId, kept });
    const role = { ...read, writes: read.writes ?? "unread" };
    const unsure = failure !== undefined && countsUnread(role, from);
    return { counts: requestCounts(role, from), ...(unsure ? { failure } : {}) };
  };
  const byStranger = async (thread: ReviewThread): Promise<Weight> => {
    const { author } = thread;
    const id = author?.id ?? "";
    const person = author !== null && author.isBot === false && !isBot(author);
    if (!person || id === "" || selfIds.includes(id) || idListed(id, externalReviewerIds)) {
      return { counts: true };
    }
    return weigh(author, thread);
  };
  const raisedBy = async (thread: ReviewThread): Promise<Weight> => {
    let failure: Error | undefined;
    for (const { author, published } of thread.replies) {
      if (!published) continue;
      const id = author?.id ?? "";
      if (author === null || id === "" || idListed(id, externalReviewerIds))
        return { counts: true };
      if (id === thread.author?.id || selfIds.includes(id) || isBot(author)) continue;
      const weight = await weigh(author, thread);
      if (weight.counts && weight.failure === undefined) return weight;
      failure ??= weight.failure;
    }
    return failure === undefined ? { counts: false } : { counts: true, failure };
  };

  const passed: ReviewThread[] = [];
  const failures: Error[] = [];
  let certain = false;
  for (const thread of threads) {
    const opened = await byStranger(thread);
    const weight = opened.counts ? opened : await raisedBy(thread);
    if (weight.failure !== undefined) failures.push(weight.failure);
    else if (!weight.counts) passed.push(thread);
    else certain = true;
  }
  const [failure] = failures;
  if (failure !== undefined && !certain) throw failure;
  return passed;
}

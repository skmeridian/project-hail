/** Tells people about requests for changes that do not block the merge, before Hail merges. */
import { isLeaseNotHeld } from "../../core/types.js";
import type { HandlerContext } from "../../core/types.js";
import { findMarker, formatMarker } from "../../util/markers.js";
import { describeUncounted } from "../gate/changeRequests.js";
import type { ChangeRequest } from "../gate/changeRequests.js";
import { DEFAULT_MAX_COMMENT_CHARS, guardOutbound } from "../outboundGuard.js";
import type { Scope } from "./common.js";
import type { HandlerDeps } from "./deps.js";
import { isDone } from "./effect.js";
import { postOnce } from "./post.js";
import { mentionsOf } from "./postNotice.js";

/** Effect kind of the comment that an account's requests do not block: key = its account id. */
export const UNCOUNTED_EFFECT = "request-not-counted";

/**
 * Posts one comment for each account whose request for changes stands and does
 * not block the merge.
 *
 * Invariants:
 * - One comment per account and pull request, whatever it submits later and
 *   whatever is pushed.
 * - It names the account and the reviews by id only, never a login or a word
 *   of a review. It mentions the people the operator configured, because
 *   nothing else keeps an unattended merge from passing over the review.
 * - It throws when it cannot post, so a caller about to merge does not.
 */
export async function tellUncounted(
  deps: HandlerDeps,
  ctx: Pick<HandlerContext, "lease" | "log">,
  scope: Scope,
  threadKey: string,
  requests: readonly ChangeRequest[],
): Promise<void> {
  const { markerNamespace: namespace, tags } = scope.settings;
  for (const accountId of new Set(requests.map((request) => request.accountId))) {
    if (accountId === null) continue;
    const key = { threadKey, kind: UNCOUNTED_EFFECT, key: accountId };
    if (await isDone(deps, scope, key)) continue;
    const reviewIds = requests
      .filter((request) => request.accountId === accountId)
      .map(({ reviewId }) => reviewId);
    const text = guardOutbound(describeUncounted({ accountId, reviewIds, holdTag: tags.hold }), {
      origin: "host",
      maxChars: DEFAULT_MAX_COMMENT_CHARS,
      commandTags: Object.values(tags),
    }).text;
    const people = mentionsOf(scope);
    const parts = [text];
    if (people.length > 0) parts.push(`Please look: ${people.join(", ")}`);
    if (namespace !== null) {
      parts.push(formatMarker(namespace, "request-not-counted", { account: accountId }));
    }
    const result = await postOnce(deps, ctx, scope, {
      threadKey,
      effectKind: UNCOUNTED_EFFECT,
      effectKey: accountId,
      body: parts.join("\n\n"),
      isThisPost: ({ body }) =>
        namespace === null
          ? body.replaceAll("\r\n", "\n").includes(text)
          : findMarker(body, namespace, "request-not-counted")?.fields["account"] === accountId,
    });
    ctx.log.event("request.not-counted", { accountId, result });
  }
}

/**
 * {@link tellUncounted} for a job that must go on whatever becomes of the
 * comment, such as one that follows a merge-queue entry. A comment that could
 * not be posted is tried again by the next look. Only a lost lease ends the job.
 */
export async function tryTellUncounted(...args: Parameters<typeof tellUncounted>): Promise<void> {
  try {
    await tellUncounted(...args);
  } catch (error) {
    if (isLeaseNotHeld(error)) throw error;
    args[1].log.event("request.not-counted", { result: "failed" });
  }
}

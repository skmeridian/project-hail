/** Tells people about reviews that do not block the merge, before Hail merges. */
import { RunnersPausedError, isLeaseNotHeld } from "../../core/types.js";
import type { HandlerContext } from "../../core/types.js";
import type { ReviewThread } from "../../forge/types.js";
import { findMarker, formatMarker } from "../../util/markers.js";
import type { ChangeRequest } from "../gate/changeRequests.js";
import { describeMoreThreads, describeUncounted } from "../gate/uncounted.js";
import { DEFAULT_MAX_COMMENT_CHARS, guardOutbound } from "../outboundGuard.js";
import type { Scope } from "./common.js";
import type { HandlerDeps } from "./deps.js";
import { isDone, markDone } from "./effect.js";
import type { GateFacts } from "./gateFacts.js";
import { OffFoundError, postOnce } from "./post.js";
import { mentionsOf } from "./postNotice.js";

/**
 * Effect kind of the comments that a review does not block. Key: the account
 * id for the one comment about an account, `threads:<n>` for the n-th further
 * comment, and `thread:<id>` for a thread that was passed over, with
 * `{ named }` for whether a comment names it.
 */
export const UNCOUNTED_EFFECT = "request-not-counted";

/** The most further comments about later threads on one pull request, so that Hail never becomes the spam. */
export const MAX_FURTHER_COMMENTS = 3;

/** What a merge passes over: requests for changes and open threads that do not block. */
export interface PassedOver {
  readonly requests: readonly ChangeRequest[];
  /** Open threads, or undefined when no thread may be passed over here. */
  readonly threads: readonly ReviewThread[] | undefined;
}

type Ctx = HandlerContext;

/** Posts one comment under `key`. True when it is posted, or was before, or shadow mode held it back. */
async function say(
  deps: HandlerDeps,
  ctx: Ctx,
  scope: Scope,
  about: { readonly threadKey: string; readonly key: string; readonly text: string },
): Promise<boolean> {
  const { markerNamespace: namespace, tags } = scope.settings;
  const text = guardOutbound(about.text, {
    origin: "host",
    maxChars: DEFAULT_MAX_COMMENT_CHARS,
    commandTags: Object.values(tags),
  }).text;
  const people = mentionsOf(scope);
  const parts = [text];
  if (people.length > 0) parts.push(`Please look: ${people.join(", ")}`);
  if (namespace !== null) {
    parts.push(formatMarker(namespace, "request-not-counted", { account: about.key }));
  }
  const result = await postOnce(deps, ctx, scope, {
    threadKey: about.threadKey,
    effectKind: UNCOUNTED_EFFECT,
    effectKey: about.key,
    body: parts.join("\n\n"),
    isThisPost: ({ body }) =>
      namespace === null
        ? body.replaceAll("\r\n", "\n").includes(text)
        : findMarker(body, namespace, "request-not-counted")?.fields["account"] === about.key,
  });
  ctx.log.event("request.not-counted", { accountId: about.key, result });
  return result === "posted" || result === "already" || result === "shadowed";
}

/**
 * Posts one comment for each account whose review does not block the merge:
 * its requests for changes that stand and its open threads.
 *
 * Invariants:
 * - One such comment per account and pull request, whatever it submits later
 *   and whatever is pushed. Threads that come after it are named together in
 *   one further comment per look, and only when `merging`. There are at most
 *   {@link MAX_FURTHER_COMMENTS} of those per pull request. After that no
 *   thread is named any more, each is recorded, and the merge goes on.
 * - It names the account, the reviews and the threads by id and place only,
 *   never by a login or a word of what was written. It mentions the people
 *   the operator configured, because nothing else keeps an unattended merge
 *   from passing over the review.
 * - It throws when it cannot post, so a caller about to merge does not.
 */
export async function tellUncounted(
  deps: HandlerDeps,
  ctx: Ctx,
  scope: Scope,
  threadKey: string,
  { requests, threads }: PassedOver,
  merging = true,
): Promise<void> {
  const row = (key: string) => ({ threadKey, kind: UNCOUNTED_EFFECT, key });
  const holdTag = scope.settings.tags.hold;
  const fresh: ReviewThread[] = [];
  for (const thread of threads ?? []) {
    if (!(await isDone(deps, scope, row(`thread:${thread.id}`)))) fresh.push(thread);
  }
  const record = async (told: readonly ReviewThread[], named: boolean): Promise<void> => {
    for (const { id } of told) await markDone(deps, scope, row(`thread:${id}`), { named });
  };
  const accounts = [...requests.map((one) => one.accountId), ...fresh.map((one) => one.author?.id)];
  const later: ReviewThread[] = [];
  for (const accountId of new Set(accounts)) {
    if (accountId === null || accountId === undefined) continue;
    const own = fresh.filter(({ author }) => author?.id === accountId);
    if (await isDone(deps, scope, row(accountId))) {
      later.push(...own);
      continue;
    }
    const reviewIds = requests
      .filter((request) => request.accountId === accountId)
      .map(({ reviewId }) => reviewId);
    const threadsPass = threads !== undefined;
    const text = describeUncounted({ accountId, reviewIds, threads: own, threadsPass, holdTag });
    if (await say(deps, ctx, scope, { threadKey, key: accountId, text })) await record(own, true);
  }
  if (later.length === 0 || !merging) return;
  for (let n = 1; n <= MAX_FURTHER_COMMENTS; n += 1) {
    const key = `threads:${String(n)}`;
    if (await isDone(deps, scope, row(key))) continue;
    const text = describeMoreThreads(later, { holdTag, last: n === MAX_FURTHER_COMMENTS });
    if (await say(deps, ctx, scope, { threadKey, key, text })) await record(later, true);
    return;
  }
  await record(later, false);
  ctx.log.event("request.not-counted", { result: "not-named", threads: later.length });
}

/** What the merge passes over, by the facts of one gate decision. */
export function passedOver({ snapshot, inputs }: GateFacts): PassedOver {
  const { changeRequests } = snapshot;
  return {
    requests: changeRequests.ok ? changeRequests.value.uncounted : [],
    threads: inputs.replyAuthors.passedThreads?.filter(({ resolved }) => !resolved),
  };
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
    if (isLeaseNotHeld(error) || error instanceof OffFoundError) throw error;
    if (error instanceof RunnersPausedError) throw error;
    args[1].log.event("request.not-counted", { result: "failed" });
  }
}

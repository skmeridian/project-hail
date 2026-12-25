import type { HandlerContext } from "../../core/types.js";
import { DEFAULT_MAX_COMMENT_CHARS, guardOutbound } from "../outboundGuard.js";

import type { Scope } from "./common.js";
import type { HandlerDeps } from "./deps.js";
import { isDone, recordFact } from "./effect.js";
import { postOnce } from "./post.js";
import type { PostResult } from "./post.js";

/** Effect kind recording that the gate passed at a head and Hail does nothing more there: key = the head, bound to it. */
export const FINISHED_EFFECT = "head-finished";
/** Effect kind of the comment that marks a pull request ready for a person to merge: key = the head. */
export const READY_EFFECT = "merge-ready";

/** Why nothing follows a pass of the gate: a person merges, the merge was only planned, the code host merges by itself once armed, or it was made (held back in shadow mode, where the row is flagged). */
export type FinishedBy = "person-merges" | "dry-run" | "requested" | "merged";

/** Where a head finished. */
interface At {
  readonly threadKey: string;
  readonly head: string;
}

const effectAt = ({ threadKey, head }: At) => ({
  threadKey,
  kind: FINISHED_EFFECT,
  key: head,
  head,
});

/**
 * Records that the gate passed at this head and that Hail does nothing more there.
 *
 * Invariants: the record belongs to one commit, so a new head has none. It is
 * flagged in shadow mode, so the head is taken up again once the repository
 * is live. A command does not look at it: it starts the first stage anyway.
 */
export async function markFinished(
  deps: HandlerDeps,
  scope: Pick<Scope, "repo" | "writes" | "modeChanged">,
  at: At,
  by: FinishedBy,
): Promise<void> {
  await recordFact(deps, scope, effectAt(at), { by });
}

/**
 * Whether the gate passed at this head with nothing left for Hail to do.
 *
 * Invariant: it says where to look next, never that a merge is allowed. An
 * event at such a head asks the gate again, which reads every fact fresh.
 */
export function isFinished(
  deps: HandlerDeps,
  scope: Pick<Scope, "repo" | "writes" | "modeChanged">,
  at: At,
): Promise<boolean> {
  return isDone(deps, scope, effectAt(at));
}

/**
 * Hands a head whose gate passed to a person: one comment per head says that
 * a person merges now, then the head is recorded as finished.
 *
 * Invariants: posted through `postOnce` (consent re-read, once per head, held
 * back in shadow mode); recorded only after the post is settled, so a crash
 * in between posts nothing twice and loses nothing. Without consent or
 * ownership nothing is recorded.
 */
export async function handOver(
  deps: HandlerDeps,
  ctx: Pick<HandlerContext, "lease">,
  scope: Scope,
  at: At,
): Promise<PostResult> {
  const { threadKey, head } = at;
  const marker = `<!-- ${scope.settings.markerNamespace ?? "hail"}: merge-ready head=${head} -->`;
  const text = `Every merge condition holds at \`${head.slice(0, 12)}\`. Hail does not merge this pull request: it is ready for a person to merge.`;
  const result = await postOnce(deps, ctx, scope, {
    threadKey,
    effectKind: READY_EFFECT,
    effectKey: head,
    head,
    body: guardOutbound(`${text}\n\n${marker}`, {
      origin: "host",
      maxChars: DEFAULT_MAX_COMMENT_CHARS,
      commandTags: Object.values(scope.settings.tags),
    }).text,
    isThisPost: (comment) => comment.body.includes(marker),
  });
  if (result !== "not-owned" && result !== "no-consent") {
    await markFinished(deps, scope, at, "person-merges");
  }
  return result;
}

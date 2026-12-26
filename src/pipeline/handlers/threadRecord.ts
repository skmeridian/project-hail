/**
 * The host's record of its answers in review threads, and what is said after
 * them: which reply of Hail's declines or defers, and which remark of a
 * reviewer ends it.
 */
import { z } from "zod";

import type { HandlerContext } from "../../core/types.js";
import type { PullRequest, ReviewThread } from "../../forge/types.js";
import type { PrActivity } from "../../reviewers/types.js";
import type { GateInputs, SettledReplyInput } from "../gate/inputs.js";
import type { Readable } from "../types.js";
import type { Scope } from "./common.js";
import type { HandlerDeps } from "./deps.js";
import { isDone, markDone, standingRow } from "./effect.js";
import type { ExternalReviewSetup } from "./stageKit.js";
import { headContains } from "./verifiedFix.js";

/**
 * The record that a reply of the host's own declines or defers the finding of
 * a review thread in the canonical form, keyed by the thread and that reply.
 * The merge gate goes by this and not by the words, which others can change on
 * the code host.
 */
export const THREAD_SETTLED_EFFECT = "thread-settled";

const recorded = z.object({ head: z.string() });

/** Records one reply as a decline or a deferral written at `head`. Not bound to the head, like a verified fix. */
export function recordSettledReply(
  deps: HandlerDeps,
  scope: Scope,
  threadKey: string,
  about: { readonly thread: string; readonly reply: string; readonly head: string },
): Promise<void> {
  const key = `${about.thread}:${about.reply}`;
  return markDone(
    deps,
    scope,
    { threadKey, kind: THREAD_SETTLED_EFFECT, key },
    { head: about.head },
  );
}

/** Whether the host recorded this very reply as a decline or a deferral, at whatever head. */
export function isSettledReply(
  deps: HandlerDeps,
  scope: Scope,
  threadKey: string,
  { thread, reply }: Omit<SettledReplyInput, "at">,
): Promise<boolean> {
  const key = { threadKey, kind: THREAD_SETTLED_EFFECT, key: `${thread}:${reply}` };
  return isDone(deps, scope, key);
}

/**
 * The replies in `threads` that the host recorded as a decline or a deferral
 * and that count at the head of `pull`: written at this head, or at one that
 * it has in its history (looked up only when `laterHeads`).
 *
 * `earlier` holds what the same job found for this head before.
 *
 * Invariant: a record that cannot be understood is none, and a read that may
 * work next time throws.
 */
export async function readSettledReplies(
  deps: HandlerDeps,
  ctx: Pick<HandlerContext, "job" | "signal">,
  scope: Scope,
  pull: PullRequest,
  threads: readonly ReviewThread[],
  known: Pick<GateInputs["replyAuthors"], "botId" | "settledReplies">,
  laterHeads: boolean,
): Promise<readonly SettledReplyInput[]> {
  if (known.botId === null) return [];
  const { threadKey } = ctx.job;
  const settled: SettledReplyInput[] = [];
  const contained = new Map<string, boolean>();
  for (const { id: thread, replies } of threads) {
    for (const { id: reply, author } of replies) {
      if (reply === undefined || author?.id !== known.botId) continue;
      const before = known.settledReplies?.find(
        (one) => one.thread === thread && one.reply === reply,
      );
      if (before !== undefined) {
        settled.push(before);
        continue;
      }
      const key = { threadKey, kind: THREAD_SETTLED_EFFECT, key: `${thread}:${reply}` };
      const row = await standingRow(deps, scope, key);
      const read = recorded.safeParse(row?.detail);
      if (row?.state !== "confirmed" || !read.success) continue;
      const { head } = read.data;
      if (head === pull.headSha) settled.push({ thread, reply, at: "measured" });
      else if (laterHeads) {
        const has = contained.get(head) ?? (await headContains(deps, ctx, pull, head));
        contained.set(head, has);
        if (has) settled.push({ thread, reply, at: "contained" });
      }
    }
  }
  return settled;
}

/**
 * The ids of the replies in `threads` by a configured external reviewer that
 * no passing verdict of the same reviewer on this head followed. Pure.
 *
 * Invariants:
 * - The verdict is the hand-off, in every form Hail accepts from that
 *   reviewer; the reply itself is prose and is not read.
 * - Fails closed: a reply without a time, and activity that could not be read,
 *   have no verdict after them.
 */
export function openRemarksOf(
  threads: readonly ReviewThread[],
  setup: ExternalReviewSetup | null,
  activity: Readable<PrActivity>,
): readonly string[] {
  if (setup === null) return [];
  const reviewers = setup.chain.reviewers.flatMap((id) => setup.reviewers.get(id) ?? []);
  const open: string[] = [];
  for (const { id = "", author, createdAt: at } of threads.flatMap(({ replies }) => replies)) {
    const reviewer = author === null ? undefined : reviewers.find((one) => one.isMine(author));
    if (reviewer === undefined) continue;
    const head = activity.ok ? activity.value.head : "";
    const passed =
      activity.ok &&
      at !== undefined &&
      reviewer.verdictAt(activity.value, head, { head, attempt: 0, at }).kind === "approved";
    if (!passed) open.push(id);
  }
  return open;
}

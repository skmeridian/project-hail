/**
 * What trusted people who requested changes ask the fixer for: the text of
 * their reviews and their open comments, as findings to answer.
 */
import { createHash } from "node:crypto";

import { answerIsAsked } from "./fixAnswer.js";
import { readTrustedRequests } from "./changeRequests.js";
import type { Scope } from "./common.js";
import type { HandlerDeps } from "./deps.js";
import { isDone, markDone } from "./effect.js";
import type { JudgedClaim } from "./fixAfter.js";
import { externalFindingId, quotedFinding } from "./fixWork.js";
import { isAuthorsOwn } from "./fixThreads.js";
import type { TextTrust } from "./fixThreads.js";
import type { StoredFinding } from "./reviewPrompt.js";
import type { Job } from "../../core/types.js";
import type { Actor } from "../../forge/types.js";

/**
 * The record that a fix round settled what a reviewer asked, keyed by the
 * finding's id, how often the reviewer had replied in that thread, and a hash
 * of the text, so an answer does not cover what the text says later. It is no
 * approval: the request goes on blocking the merge.
 */
export const REQUEST_ANSWERED_EFFECT = "fix-request-answered";

/** One thing a trusted reviewer asks for. */
export interface RequestedWork {
  readonly finding: StoredFinding;
  /** The review it belongs to. */
  readonly reviewId: string;
  /** The key of its {@link REQUEST_ANSWERED_EFFECT} row. */
  readonly answerKey: string;
}

/** What {@link readRequestedWork} decides from. */
export interface RequestedWorkInput {
  readonly deps: HandlerDeps;
  readonly scope: Scope;
  readonly threadKey: string;
  readonly job: Pick<Job, "payload">;
  /** Whether a request may start this round by itself (`requestsThatStart`). */
  readonly starts: boolean;
  /** The other findings of the round. An id among them is not handed on twice. */
  readonly findings: readonly StoredFinding[];
  /** What the fixer may read of an account's text (`fixTrust`). */
  readonly trust: (author: Actor | null) => Promise<TextTrust>;
}

/**
 * The reviews that request changes, still stand and are by a trusted account:
 * each review's text, and each of that reviewer's open threads in it.
 *
 * Invariants:
 * - Trust is the right to use the fix command, by account id and read in this
 *   job. An account that is not trusted, or whose role could not be read,
 *   gives nothing: neither its text nor a count of it.
 * - A text counts only as far as it is still that account's (`isAuthorsOwn`):
 *   one that somebody else changed or hid, or of which the code host cannot
 *   say so, gives nothing. The request goes on blocking the merge.
 * - A request goes along when the round has other findings, when a person
 *   asked for the fix by command, or when a request may start one by itself.
 * - What an earlier round settled goes along as MINOR, for context: it needs
 *   no second answer until the reviewer replies there or changes the text, or a person
 *   asks again.
 * - A read that fails throws; it is never "nobody asks for anything".
 */
export async function readRequestedWork(input: RequestedWorkInput): Promise<RequestedWork[]> {
  const { deps, scope, threadKey, job, findings, trust, starts } = input;
  const byCommand = answerIsAsked(job);
  if (findings.length === 0 && !byCommand && !starts) return [];
  const requests = await readTrustedRequests(deps, scope, threadKey);
  if (requests.length === 0) return [];
  const texts = requests.some(({ body }) => body.trim() !== "")
    ? ((await scope.host.reviews.texts?.(scope.pr)) ?? [])
    : [];
  const threads = (await scope.host.threads.list(scope.pr)).filter(({ resolved }) => !resolved);
  const taken = new Set(findings.map(({ id }) => id));
  const work: RequestedWork[] = [];
  const add = async (
    reviewId: string,
    ref: Parameters<typeof quotedFinding>[0],
    text: string,
    replies: number,
  ): Promise<void> => {
    const id = externalFindingId(ref);
    if (text.trim() === "" || taken.has(id)) return;
    taken.add(id);
    const words = createHash("sha256").update(text).digest("hex").slice(0, 16);
    const answerKey = `${id}:${String(replies)}:${words}`;
    const row = { threadKey, kind: REQUEST_ANSWERED_EFFECT, key: answerKey };
    const settled = !byCommand && (await isDone(deps, scope, row));
    const finding = quotedFinding(ref, text);
    work.push({
      ...{ reviewId, answerKey },
      finding: settled
        ? {
            ...finding,
            severity: "MINOR",
            title: `(answered in an earlier round) ${finding.title}`,
          }
        : finding,
    });
  };
  for (const { id: reviewId, author } of requests) {
    const text = texts.find((item) => item.reviewId === reviewId);
    if (text !== undefined && (await isAuthorsOwn({ ...text, author }, trust))) {
      await add(reviewId, { source: "review", id: reviewId }, text.body, 0);
    }
    for (const thread of threads) {
      if (thread.reviewId !== reviewId || thread.author?.id !== author.id) continue;
      if (!(await isAuthorsOwn(thread, trust))) continue;
      const { id, path, line } = thread;
      const replies = thread.replies.filter((reply) => reply.author?.id === author.id).length;
      const where = {
        ...(path === null ? {} : { path }),
        ...(line === null ? {} : { line }),
      };
      await add(reviewId, { source: "thread", id, ...where }, thread.body, replies);
    }
  }
  return work;
}

/** Records which requests the round settled: a verified fix, or a decline on a maintainer instruction. */
export async function recordRequestsAnswered(
  deps: HandlerDeps,
  scope: Scope,
  threadKey: string,
  work: readonly RequestedWork[],
  judged: readonly JudgedClaim[],
): Promise<void> {
  for (const { finding, answerKey } of work) {
    const claim = judged.find((item) => item.finding === finding.id);
    if (claim?.judgement !== "verified" && claim?.judgement !== "accepted") continue;
    const row = { threadKey, kind: REQUEST_ANSWERED_EFFECT, key: answerKey };
    await markDone(deps, scope, row, { claimed: claim.claimed });
  }
}

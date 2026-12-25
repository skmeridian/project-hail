/**
 * What trusted people who requested changes ask the fixer for: the text of
 * their reviews and their open comments, as findings to answer.
 */
import { answerIsAsked } from "./fixAnswer.js";
import { readTrustedRequests } from "./changeRequests.js";
import type { Scope } from "./common.js";
import type { HandlerDeps } from "./deps.js";
import { isDone, markDone } from "./effect.js";
import type { JudgedClaim } from "./fixAfter.js";
import { externalFindingId, quotedFinding } from "./fixWork.js";
import type { StoredFinding } from "./reviewPrompt.js";
import type { Job } from "../../core/types.js";

/**
 * The record that a fix round settled what a reviewer asked, keyed by the
 * finding's id and how often the reviewer had replied in that thread. It is
 * no approval: the request goes on blocking the merge.
 */
export const REQUEST_ANSWERED_EFFECT = "fix-request-answered";

/** One thing a trusted reviewer asks for. */
export interface RequestedWork {
  readonly finding: StoredFinding;
  /** The key of its {@link REQUEST_ANSWERED_EFFECT} row. */
  readonly answerKey: string;
}

/** What {@link readRequestedWork} decides from. */
export interface RequestedWorkInput {
  readonly deps: HandlerDeps;
  readonly scope: Scope;
  readonly threadKey: string;
  readonly job: Pick<Job, "payload">;
  /** The other findings of the round. An id among them is not handed on twice. */
  readonly findings: readonly StoredFinding[];
}

/**
 * The reviews that request changes, still stand and are by a trusted account:
 * each review's text, and each of that reviewer's open threads in it.
 *
 * Invariants:
 * - Trust is the right to use the fix command, by account id and read in this
 *   job. An account that is not trusted, or whose role could not be read,
 *   gives nothing: neither its text nor a count of it.
 * - A request alone starts no model run. It goes along when the round has
 *   other findings, or when a person asked for the fix by command.
 * - What an earlier round settled goes along as MINOR, for context: it needs
 *   no second answer until the reviewer replies there or a person asks again.
 * - A read that fails throws; it is never "nobody asks for anything".
 */
export async function readRequestedWork(input: RequestedWorkInput): Promise<RequestedWork[]> {
  const { deps, scope, threadKey, job, findings } = input;
  const byCommand = answerIsAsked(job);
  if (findings.length === 0 && !byCommand) return [];
  const requests = await readTrustedRequests(deps, scope, threadKey);
  if (requests.length === 0) return [];
  const threads = (await scope.host.threads.list(scope.pr)).filter(({ resolved }) => !resolved);
  const taken = new Set(findings.map(({ id }) => id));
  const work: RequestedWork[] = [];
  const add = async (
    ref: Parameters<typeof quotedFinding>[0],
    text: string,
    replies: number,
  ): Promise<void> => {
    const id = externalFindingId(ref);
    if (text.trim() === "" || taken.has(id)) return;
    taken.add(id);
    const answerKey = `${id}:${String(replies)}`;
    const row = { threadKey, kind: REQUEST_ANSWERED_EFFECT, key: answerKey };
    const settled = !byCommand && (await isDone(deps, scope, row));
    const finding = quotedFinding(ref, text);
    work.push({
      answerKey,
      finding: settled
        ? {
            ...finding,
            severity: "MINOR",
            title: `(answered in an earlier round) ${finding.title}`,
          }
        : finding,
    });
  };
  for (const { id: reviewId, author, body } of requests) {
    await add({ source: "review", id: reviewId }, body, 0);
    for (const thread of threads) {
      if (thread.reviewId !== reviewId || thread.author?.id !== author.id) continue;
      const { id, path, line } = thread;
      const replies = thread.replies.filter((reply) => reply.author?.id === author.id).length;
      const where = {
        ...(path === null ? {} : { path }),
        ...(line === null ? {} : { line }),
      };
      await add({ source: "thread", id, ...where }, thread.body, replies);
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

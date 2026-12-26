import { isDeepStrictEqual } from "node:util";

import { LeaseLostError } from "../../core/types.js";
import type { HandlerContext, NewJob } from "../../core/types.js";
import { RateLimited, currentChecks, isHostError, threadKeyFor } from "../../forge/types.js";
import type { QueueLine } from "../../forge/types.js";
import { writeModeOf } from "../../forge/writeGuard.js";
import { gateBlockedNotice, noticeKey } from "../notices.js";
import type { Notice } from "../types.js";
import { NOTICE_EFFECT, stopJob } from "./common.js";
import type { Scope } from "./common.js";
import { isDone } from "./effect.js";
import { readGateFacts } from "./gateFacts.js";
import type { GateDeps, GateFacts } from "./gateFacts.js";
import { QUEUE_POLL_MS, RECHECK_MS } from "./mergeRun.js";
import { COMMENT_LOOK_MS } from "./newComments.js";
import { blockNotice, blockWords, hasUnheard, isSwitchedOff } from "./queueBlock.js";
import { mayAct, queueBlocks } from "./queueBlock.js";
import type { QueueBlock } from "./queueBlock.js";
import { wakeLook } from "./queueHold.js";
import { publishReviewCheck, reviewCheckState, standingState } from "./reviewCheck.js";
import { unpublishedBlocker } from "./reviewCheck.js";

/** The job that looks at an entry, and the pull request it is about. */
export interface QueueLook {
  readonly deps: GateDeps;
  readonly ctx: Pick<HandlerContext, "lease" | "log" | "job" | "signal">;
  readonly scope: Scope;
  readonly threadKey: string;
}

/** Whether the code host did not answer, or refused; anything else is Hail's own and must not be swallowed. */
export function isHostFailure(error: unknown): boolean {
  return isHostError(error) || error instanceof RateLimited;
}

/** Whether Hail publishes its own check here at all, so that a queue may wait for it. */
export function publishes({ host, repo, settings }: Scope): boolean {
  const { checks, mergeQueue } = host;
  if (settings.reviewCheck === undefined || writeModeOf(host, repo) !== "live") return false;
  return checks.ownSource !== undefined && mergeQueue?.line !== undefined;
}

/** How soon an entry is looked at again: sooner while the queue may wait for Hail's own check. */
export function queueLookMs(
  scope: Scope,
  { answered, unheard }: Pick<AtQueue, "answered" | "unheard"> = NOTHING,
): number {
  if (unheard) return COMMENT_LOOK_MS;
  return publishes(scope) && !answered ? RECHECK_MS : QUEUE_POLL_MS;
}

/** What a look at Hail's own check on the queue's commit found and did. */
export interface AtQueue {
  /** Whether that commit has its answer, so that the entry needs no early look. */
  readonly answered: boolean;
  /** Something that was read is in the way, and the check says pending because of it. */
  readonly blocked: boolean;
  /** A success is due but for a comment that waits for its job. */
  readonly unheard: boolean;
  /** A person's `off` is in the way: nothing more is said on the pull request. */
  readonly off: boolean;
  /** Whether a success of Hail's stands there now, which only another look can take back. */
  readonly success: boolean;
  /** A notice says, or is about to say, that the entry waits for a request for changes or an open review thread. */
  readonly explained: boolean;
  /** That notice, or the one that the code host refuses Hail's check, until it was posted. */
  readonly told: readonly NewJob[];
  /** While something is in the way: the looks at the entries behind with a success, whose commits hold this pull request too. */
  readonly behind: readonly NewJob[];
}

const NOTHING: AtQueue = {
  ...{ answered: false, blocked: false, unheard: false, off: false },
  ...{ success: false, explained: false },
  told: [],
  behind: [],
};

/** Why a success goes back that rests on a check which is none any more, where Hail may write nothing else. */
const RESTS_ON = {
  reason: "queue-ahead-not-passed",
  words:
    "Hail's own check is no longer a success for this pull request or for one ahead of it in the queue.",
};

/**
 * Publishes Hail's own check on the commit that a merge queue built for this
 * pull request, when it is due, or takes it back.
 *
 * The commit holds the base, this pull request and every one ahead of it in
 * the queue, and a queue may merge all of them on the last green commit. So
 * the answer is about all of them, and the text says that the commit itself
 * was not reviewed.
 *
 * Invariants:
 * - `success` only when the reviews of this head passed by the gate's own
 *   conditions, and Hail's own check is a success at this head, and at the
 *   head and at the queue's commit of every entry ahead. The second says that
 *   nothing was in the way of that entry when Hail last looked; a commit that
 *   is not built or not known counts as no success. The reviews, the entries and what may
 *   be in the way are read again when the write leaves, after every wait; any difference publishes nothing.
 * - `success` also needs the opt-in, a trusted author, no hold, no `off`, no request for changes, no open
 *   thread and the kill switch off. The queue merges without asking the gate again.
 * - A hold, an `off`, a person's request for changes, an open thread or the kill switch takes a success
 *   back, also without consent, and so does each of them that cannot be read (ADR 0011).
 *   A withdrawn opt-in alone takes nothing back and publishes nothing new.
 * - When Hail's check is no success any more at this head, or for one ahead, the success goes back
 *   also without consent: the commit holds all of them.
 * - While something stops this entry, the entries behind that Hail follows and that still show a
 *   success are looked at now.
 * - A hold and an `off` count although no job handled their comment yet. Any other comment or event
 *   that waits for its job only delays a new success, because it may be a command.
 * - A list of entries that came back cut off never leads to a success.
 * - A success that no longer holds, of this head or of one ahead, is taken
 *   back at the same commit. A new commit of the queue is decided anew; nothing is carried over.
 * - Before a success is taken back, what is in the way is read once more.
 * - Whatever is written, the queue's commit still stands for the head that was judged, read right before.
 * - A write that is refused for want of permission is no answer: one notice says what to grant.
 * - What the code host does not answer publishes nothing, and following the entry goes on.
 */
export async function showAtQueue(look: QueueLook, facts: GateFacts): Promise<AtQueue> {
  const { ctx, scope } = look;
  const { pr } = facts.snapshot;
  if (!publishes(scope) || (pr.ok && pr.value.state !== "open")) {
    return { ...NOTHING, answered: true };
  }
  try {
    return await show(look, facts);
  } catch (error) {
    if (!isHostFailure(error)) throw error;
    const reason = isHostError(error) ? error.kind : "rate-limited";
    ctx.log.event("checks.queue-unread", { repo: scope.repo.slug, reason });
    return NOTHING;
  }
}

/**
 * The same for the ways a look at an entry ends without
 * {@link showAtQueue}: a stop, a hold, or a gate that blocks. Reads no facts
 * unless Hail has answered on the queue's commit.
 *
 * Invariant: a failure is thrown, unlike there, because nobody may look at the entry again. Facts
 * that cannot be read count as a block, as with `facts` null.
 *
 * @param facts Null when they could not be read, which counts as a block. Absent: they are read here.
 */
export async function takeBackAtQueue(look: QueueLook, facts?: GateFacts | null): Promise<AtQueue> {
  const { scope } = look;
  const pr = facts?.snapshot.pr;
  if (!publishes(scope) || (pr?.ok === true && pr.value.inMergeQueue === false)) return NOTHING;
  if (facts !== undefined) return show(look, facts);
  const { commit = null } = (await scope.host.mergeQueue?.line?.(scope.pr)) ?? {};
  if (commit === null || (await standingAt(scope, commit)) === null) return NOTHING;
  return show(look, await readAgain(look));
}

/** What Hail's own check says at a commit, read now. */
async function standingAt({ host, repo, settings }: Scope, sha: string) {
  const source = (await host.checks.ownSource?.()) ?? "";
  const runs = currentChecks(await host.checks.atCommit(repo, sha), sha);
  return standingState(runs, settings.reviewCheck ?? "", source);
}

/** What is in the way now. The kill switch is read here, the rest comes from `facts`. */
async function blocksOf({ facts: read }: GateDeps, facts: GateFacts | null): Promise<QueueBlock[]> {
  return queueBlocks(facts, await read.killSwitch().catch(() => null));
}

/** The notice as a job, unless it was posted at this head. */
export async function tellOnce(
  { deps, scope }: Pick<QueueLook, "deps" | "scope">,
  notice: Notice,
): Promise<NewJob[]> {
  const { threadKey, head } = notice;
  const key = { threadKey, kind: NOTICE_EFFECT, key: noticeKey(notice), head };
  return (await isDone(deps, scope, key)) ? [] : [stopJob(notice)];
}

/** What the pull request is told about a request for changes or an open thread that keeps it waiting in the queue. Nobody is told without consent. */
async function tellWhy(
  look: QueueLook,
  head: string,
  facts: GateFacts | null,
  blocks: readonly QueueBlock[],
): Promise<Pick<AtQueue, "explained" | "told">> {
  const { scope, threadKey } = look;
  const check = scope.settings.reviewCheck ?? "";
  const notice = blockNotice(blocks, { threadKey, head, check });
  if (notice === null || facts === null || !mayAct(facts)) return { explained: false, told: [] };
  return { explained: true, told: await tellOnce(look, notice) };
}

/** The one notice that the code host does not let Hail publish its check, which the queue waits for. */
async function tellRefused(
  look: QueueLook,
  head: string,
  facts: GateFacts | null,
): Promise<NewJob[]> {
  const { scope, threadKey } = look;
  if (facts === null || !mayAct(facts)) return [];
  const { reviewCheck = "", tags } = scope.settings;
  const context = { threadKey, head, retryTag: tags.retry };
  return tellOnce(look, gateBlockedNotice(context, [unpublishedBlocker(reviewCheck)]));
}

/**
 * The looks, now, at the entries behind that Hail follows and that still show a success.
 *
 * Asked for at every look of an entry that something stops, and not only when its own success
 * goes back: the job may have died in between, and an entry whose look was running then has no
 * planned look to wake and may have read the earlier success. The next look here finds it. Where none follows, as after an
 * `off`, the next planned look of that entry does, because it reads this one's check.
 */
async function wakeBehind({ deps, scope }: QueueLook, { behind }: QueueLine): Promise<NewJob[]> {
  const jobs: NewJob[] = [];
  for (const { pr, commit } of behind) {
    if (commit === null || (await standingAt(scope, commit)) !== "success") continue;
    jobs.push(...(await wakeLook(deps, threadKeyFor(pr, deps.forges.defaultForgeId))));
  }
  return jobs;
}

/** The facts read again. Null: they could not be read. */
async function readAgain({ deps, ctx, scope }: QueueLook): Promise<GateFacts | null> {
  try {
    return await readGateFacts(deps, ctx, scope);
  } catch (error) {
    if (error instanceof LeaseLostError) throw error;
    return null;
  }
}

async function show(look: QueueLook, facts: GateFacts | null): Promise<AtQueue> {
  const { deps, ctx, scope, threadKey } = look;
  const { host, repo } = scope;
  const read = (): Promise<QueueLine | null> =>
    host.mergeQueue?.line?.(scope.pr) ?? Promise.resolve(null);
  const stateOf = ({ snapshot, inputs }: GateFacts) =>
    reviewCheckState(snapshot, inputs, deps.stages(repo));
  const headOf = ({ snapshot }: GateFacts) => (snapshot.pr.ok ? snapshot.pr.value.headSha : null);

  const line = await read();
  if (line === null || line.commit === null) return NOTHING;
  const { commit } = line;
  const head = (facts === null ? null : headOf(facts)) ?? line.headSha;
  if (line.headSha !== head) return NOTHING;
  const sameHead = async (): Promise<boolean> => {
    const now = await read();
    return now?.commit === commit && now.headSha === head;
  };
  const stands = await standingAt(scope, commit);

  const allPassed = async (): Promise<boolean> => {
    for (const sha of [head, ...line.ahead.flatMap((entry) => [entry.headSha, entry.commit])]) {
      if (sha === null || (await standingAt(scope, sha)) !== "success") return false;
    }
    return true;
  };
  const takenBack = (reason: string): Promise<NewJob[]> => {
    ctx.log.event("checks.queue-taken-back", { repo: repo.slug, head, reason });
    return wakeBehind(look, line);
  };

  let known = facts;
  let blocks = await blocksOf(deps, known);
  if (blocks.length > 0) {
    if (stands !== "success" && stands !== "pending") return NOTHING;
    let behind: readonly NewJob[];
    if (stands === "success") {
      // Once more, right before the write: a person may just have lifted it.
      known = await readAgain(look);
      blocks = await blocksOf(deps, known);
      const moved = known !== null && (headOf(known) ?? head) !== head;
      if (moved || blocks.length === 0) return { ...NOTHING, success: true };
      const reason = blocks.map(({ what }) => what).join("+");
      const result = await publishReviewCheck(deps, ctx, scope, {
        ...{ threadKey, head, state: "pending", stopped: { reason, words: blockWords(blocks) } },
        ...{ queueCommit: commit, still: sameHead },
      });
      if (result !== "stands") {
        const told = result === "refused" ? await tellRefused(look, head, known) : [];
        return { ...NOTHING, success: true, told };
      }
      for (const { what } of blocks) {
        deps.metrics.inc("hail_queue_checks_taken_back_total", { reason: what });
      }
      behind = await takenBack(reason);
    } else {
      behind = await wakeBehind(look, line);
    }
    const blocked = blocks.some(({ detail }) => detail !== null);
    const off = isSwitchedOff(blocks);
    return { ...NOTHING, blocked, off, behind, ...(await tellWhy(look, head, known, blocks)) };
  }
  // Without consent Hail does nothing new here. What stands was given for this very commit.
  if (facts === null || !mayAct(facts)) {
    if (stands !== "success") return NOTHING;
    if (await allPassed()) return { ...NOTHING, success: true };
    const result = await publishReviewCheck(deps, ctx, scope, {
      ...{ threadKey, head, state: "pending", stopped: RESTS_ON },
      ...{ queueCommit: commit, still: sameHead },
    });
    if (result !== "stands") return { ...NOTHING, success: true };
    deps.metrics.inc("hail_queue_checks_taken_back_total", { reason: RESTS_ON.reason });
    return { ...NOTHING, behind: await takenBack(RESTS_ON.reason) };
  }

  const state = stateOf(facts);
  if (state === null) return NOTHING;
  // Without a success of everything in the commit, there is none for the commit.
  const due = state === "success" && !(await allPassed()) ? "pending" : state;
  const answer = { ...NOTHING, answered: due !== "pending", success: due === "success" };
  if (stands === due) {
    // Its own reviews are the reason, and not an entry ahead, which wakes them itself.
    const stops = due !== "success" && state !== "success";
    return stops ? { ...answer, behind: await wakeBehind(look, line) } : answer;
  }
  if (due === "pending" && stands === null) return NOTHING;
  if (due === "success") {
    if (hasUnheard(facts)) return { ...NOTHING, unheard: true };
    if (!line.complete) {
      ctx.log.event("checks.queue-incomplete", { repo: repo.slug, head });
      return NOTHING;
    }
  }
  // Everything once more, right before the write: all of it may have changed since.
  let unheard = false;
  const stillPassed = async (): Promise<boolean> => {
    if (!(await allPassed())) return false;
    const now = await readGateFacts(deps, ctx, scope);
    if (stateOf(now) !== state || headOf(now) !== head || !mayAct(now)) return false;
    if ((await blocksOf(deps, now)).length > 0) return false;
    unheard = hasUnheard(now);
    return !unheard && isDeepStrictEqual(await read(), line);
  };
  const result = await publishReviewCheck(deps, ctx, scope, {
    ...{ threadKey, head, state: due, queueCommit: commit },
    still: due === "success" ? stillPassed : sameHead,
  });
  if (result === "stands") {
    if (stands !== "success") return answer;
    return { ...answer, behind: await takenBack("queue-reviews-not-passed") };
  }
  if (unheard) return { ...NOTHING, unheard };
  const told = result === "refused" ? await tellRefused(look, head, facts) : [];
  return { ...NOTHING, success: stands === "success", told };
}

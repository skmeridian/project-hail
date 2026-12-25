import { isDeepStrictEqual } from "node:util";

import type { HandlerContext } from "../../core/types.js";
import { RateLimited, currentChecks, isHostError } from "../../forge/types.js";
import type { QueueLine } from "../../forge/types.js";
import { writeModeOf } from "../../forge/writeGuard.js";
import type { Scope } from "./common.js";
import { readGateFacts } from "./gateFacts.js";
import type { GateDeps, GateFacts } from "./gateFacts.js";
import { QUEUE_POLL_MS, RECHECK_MS } from "./mergeRun.js";
import { nothingStops, publishReviewCheck, reviewCheckState } from "./reviewCheck.js";
import { standingState } from "./reviewCheck.js";

/** The job that looks at an entry, and the pull request it is about. */
export interface QueueLook {
  readonly deps: GateDeps;
  readonly ctx: Pick<HandlerContext, "lease" | "log" | "job">;
  readonly scope: Scope;
  readonly threadKey: string;
}

/** Whether the code host did not answer, or refused; anything else is Hail's own and must not be swallowed. */
export function isHostFailure(error: unknown): boolean {
  return isHostError(error) || error instanceof RateLimited;
}

/** Whether Hail publishes its own check here at all, so that a queue may wait for it. */
function publishes({ host, repo, settings }: Scope): boolean {
  const { checks, mergeQueue } = host;
  if (settings.reviewCheck === undefined || writeModeOf(host, repo) !== "live") return false;
  return checks.ownSource !== undefined && mergeQueue?.line !== undefined;
}

/** How soon an entry is looked at again: sooner while the queue may wait for Hail's own check. */
export function queueLookMs(scope: Scope, answered = false): number {
  return publishes(scope) && !answered ? RECHECK_MS : QUEUE_POLL_MS;
}

/**
 * Publishes Hail's own check on the commit that a merge queue built for this
 * pull request, when it is due. Returns whether that commit has its answer.
 *
 * The commit holds the base, this pull request and every one ahead of it in
 * the queue, and a queue may merge all of them on the last green commit. So
 * the answer is about all of them, and the text says that the commit itself
 * was not reviewed.
 *
 * Invariants:
 * - `success` only when the reviews of this head passed by the gate's own
 *   conditions, and Hail's own check is a success at this head and at the
 *   head of every entry ahead. The reviews and the entries are read again
 *   right before the write; any difference publishes nothing.
 * - `success` also needs what the gate asks of a merge beside the reviews and
 *   a person can change at any time: consent, no hold, no open thread
 *   (`nothingStops`), and the kill switch off. The queue merges without asking
 *   the gate again. Once one of them no longer holds, or cannot be read, a
 *   success is taken back, also without consent (ADR 0011).
 * - A list of entries that came back cut off never leads to a success.
 * - A success that no longer holds, of this head or of one ahead, is taken
 *   back at the same commit. A new commit of the queue is decided anew; nothing is carried over.
 * - What cannot be read publishes nothing, and following the entry goes on.
 */
export async function showAtQueue(look: QueueLook, facts: GateFacts): Promise<boolean> {
  const { ctx, scope } = look;
  const { pr } = facts.snapshot;
  if (!publishes(scope) || (pr.ok && pr.value.state !== "open")) return true;
  try {
    return await show(look, facts);
  } catch (error) {
    if (!isHostFailure(error)) throw error;
    const reason = isHostError(error) ? error.kind : "rate-limited";
    ctx.log.event("checks.queue-unread", { repo: scope.repo.slug, reason });
    return false;
  }
}

/**
 * Takes a success on the queue's commit back when this pull request may no
 * longer merge. For the ways a look at an entry ends without
 * {@link showAtQueue}: a stop, a hold, or a gate that blocks. Reads no facts
 * unless such a success stands.
 *
 * Invariant: a failure is thrown, unlike there, because nobody may look at the entry again.
 *
 * @param facts Null when they could not be read, which counts as a stop. Absent: they are read here.
 */
export async function takeBackAtQueue(look: QueueLook, facts?: GateFacts | null): Promise<void> {
  const { deps, scope, threadKey } = look;
  const pr = facts?.snapshot.pr;
  if (!publishes(scope) || (pr?.ok === true && pr.value.inMergeQueue === false)) return;
  const { commit = null } = (await scope.host.mergeQueue?.line?.(scope.pr)) ?? {};
  if (commit === null || (await standingAt(scope, commit)) !== "success") return;
  await show(look, facts === undefined ? await readGateFacts(deps, scope, threadKey) : facts);
}

/** What Hail's own check says at a commit, read now. */
async function standingAt({ host, repo, settings }: Scope, sha: string) {
  const source = (await host.checks.ownSource?.()) ?? "";
  const runs = currentChecks(await host.checks.atCommit(repo, sha), sha);
  return standingState(runs, settings.reviewCheck ?? "", source);
}

/** Whether this pull request may merge as far as people and operators decide it. */
async function mayMerge(deps: GateDeps, { snapshot, inputs }: GateFacts): Promise<boolean> {
  if (!nothingStops(snapshot, inputs)) return false;
  // A kill switch that cannot be read is on.
  return !(await deps.facts.killSwitch().catch(() => true));
}

async function show(look: QueueLook, facts: GateFacts | null): Promise<boolean> {
  const { deps, ctx, scope, threadKey } = look;
  const { host, repo } = scope;
  const read = (): Promise<QueueLine | null> =>
    host.mergeQueue?.line?.(scope.pr) ?? Promise.resolve(null);
  const stateOf = ({ snapshot, inputs }: GateFacts) =>
    reviewCheckState(snapshot, inputs, deps.stages(repo));
  const headOf = ({ snapshot }: GateFacts) => (snapshot.pr.ok ? snapshot.pr.value.headSha : null);

  const line = await read();
  if (line === null || line.commit === null) return false;
  const { commit } = line;
  if (facts === null || !(await mayMerge(deps, facts))) {
    if ((await standingAt(scope, commit)) !== "success") return false;
    await publishReviewCheck(deps, ctx, scope, {
      ...{ threadKey, head: line.headSha, state: "pending", stopped: true },
      queueCommit: commit,
    });
    return false;
  }
  const state = stateOf(facts);
  const head = headOf(facts);
  if (state === null || line.headSha !== head) return false;
  const allPassed = async (): Promise<boolean> => {
    for (const sha of [head, ...line.ahead.map((entry) => entry.headSha)]) {
      if ((await standingAt(scope, sha)) !== "success") return false;
    }
    return true;
  };
  // Without a success of everything in the commit, there is none for the commit.
  const due = state === "success" && !(await allPassed()) ? "pending" : state;
  const stands = await standingAt(scope, commit);
  if (stands === due) return due !== "pending";
  if (due === "pending" && stands === null) return false;
  if (due === "success") {
    if (!line.complete) {
      ctx.log.event("checks.queue-incomplete", { repo: repo.slug, head });
      return false;
    }
    // Everything once more, right before the write: all of it may have changed since.
    if (!(await allPassed())) return false;
    const now = await readGateFacts(deps, scope, threadKey);
    if (stateOf(now) !== state || headOf(now) !== head) return false;
    if (!(await mayMerge(deps, now)) || !isDeepStrictEqual(await read(), line)) return false;
  }
  const result = await publishReviewCheck(deps, ctx, scope, {
    ...{ threadKey, head, state: due },
    queueCommit: commit,
  });
  return result !== "off" && due !== "pending";
}

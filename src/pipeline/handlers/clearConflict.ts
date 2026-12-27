import type { HandlerContext, NewJob } from "../../core/types.js";
import type { PullRequest } from "../../forge/types.js";

import { isLoopStep } from "./carried.js";
import { baseTipOf, otherLiveJobs } from "./common.js";
import type { Scope } from "./common.js";
import type { HandlerDeps } from "./deps.js";
import { recordFact, standingRow } from "./effect.js";
import type { GateFacts } from "./gateFacts.js";
import { stepJob } from "./stages.js";

/** Effect kind: a look at the published check started the conflict step. Key `<head>:<base tip>`, detail `{ job }`. */
export const CLEAR_CONFLICT_EFFECT = "clear-conflict";

/**
 * The step that settles a conflict with the base branch, while Hail's check
 * tells another merger that nothing holds the pull request back. Empty when
 * there is no conflict, or somebody is at work.
 *
 * That merger waits for the branch, and the gate may have parked or stopped
 * for something the merger settles itself, such as an approval it gives right
 * before the merge. So the conflict does not wait for the gate.
 *
 * Invariants:
 * - Once for a head and a base commit. A person's `retry` asks again.
 * - It ends no wait and tells nobody. The step itself reads consent, the
 *   holds, the limits and the budget, and tells a person when it cannot go on.
 * - Not while the pull request is in a merge queue: a push would take it out.
 */
export async function conflictWhileClear(
  deps: HandlerDeps,
  { job }: Pick<HandlerContext, "job">,
  scope: Scope,
  pull: PullRequest,
  facts: Pick<GateFacts, "snapshot">,
): Promise<NewJob[]> {
  const { mergeability } = facts.snapshot;
  if (!mergeability.ok || mergeability.value.conflicts !== "conflicting") return [];
  if (pull.inMergeQueue === true) return [];
  if ((await otherLiveJobs(deps, job)).some(isLoopStep)) return [];
  const { threadKey } = job;
  const head = pull.headSha;
  const key = `${head}:${await baseTipOf(scope, pull)}`;
  const once = { threadKey, kind: CLEAR_CONFLICT_EFFECT, key, head };
  await recordFact(deps, scope, once, { job: job.id });
  const row = await standingRow(deps, scope, once);
  // The same job again after a crash gets the same answer.
  if (row?.detail?.["job"] !== job.id) return [];
  return [stepJob("run.resolve-conflict", threadKey, head)];
}

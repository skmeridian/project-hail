import type { HandlerContext, Job, NewJob } from "../../core/types.js";
import type { CodeHost, RepoRef } from "../../forge/types.js";
import { writeModeOf } from "../../forge/writeGuard.js";

import type { HandlerDeps } from "./deps.js";
import { stepJob } from "./stages.js";

/** Effect kind: an advisory answer sent the thread to the fixer. Key `<commit>:<mode>`, detail `{ job }`. */
export const ADVISORY_FIX_EFFECT = "external-advisory-fix";

/** Payload field of a look for the late answer of an advisory reviewer. */
const LATE_LOOK = "late";

/** Whether a job only looks for a late answer. It carries nothing: when there is none, it ends without a next step. */
export const isLateLook = (job: Pick<Job, "payload">): boolean => job.payload[LATE_LOOK] === true;

/** The one fix round for a commit, and apart from that of shadow mode, which stands for no live one. */
const keyOf = (host: CodeHost, repo: RepoRef, head: string): string =>
  `${head}:${writeModeOf(host, repo)}`;

/**
 * Whether this job may send the thread to the fixer for an advisory answer.
 *
 * Invariant: at most one job does for a commit. An advisory finding that the
 * fixer declined still stands, and would otherwise start it again and again.
 * The same job repeated after a crash gets the same answer. Asked last, so
 * that a round which a limit stopped is not spent.
 */
export async function takeAdvisoryFix(
  deps: Pick<HandlerDeps, "effects">,
  ctx: Pick<HandlerContext, "job">,
  { host, repo }: { readonly host: CodeHost; readonly repo: RepoRef },
  head: string,
): Promise<boolean> {
  const { threadKey, id } = ctx.job;
  const key = keyOf(host, repo, head);
  await deps.effects.record(threadKey, ADVISORY_FIX_EFFECT, key, { job: id });
  const row = await deps.effects.get(threadKey, ADVISORY_FIX_EFFECT, key);
  return row?.detail?.["job"] === id;
}

/**
 * The look for the answer of an advisory reviewer that came after the wait for
 * it had ended. The gate has parked by then, and nothing else would take the
 * findings to the fixer.
 *
 * Invariants:
 * - Anybody may write comments and reviews, so at most one look is queued, and
 *   a queued one is never put off by a later event.
 * - Empty once the commit had its fix round, and where the repository has
 *   advisory findings only recorded.
 *
 * @param availableAt When it looks: events of the same kind are gathered first.
 */
export async function lookForLateAnswer(
  deps: Pick<HandlerDeps, "effects" | "forges" | "jobs" | "threads">,
  scope: {
    readonly repo: RepoRef;
    readonly settings: Pick<ReturnType<HandlerDeps["settingsFor"]> & object, "fixesAdvisory">;
  },
  threadKey: string,
  availableAt: Date,
): Promise<NewJob[]> {
  if (scope.settings.fixesAdvisory !== true) return [];
  const head = (await deps.threads.get(threadKey))?.headSha ?? null;
  if (head === null) return [];
  const key = keyOf(deps.forges.get(scope.repo.forgeId), scope.repo, head);
  if ((await deps.effects.get(threadKey, ADVISORY_FIX_EFFECT, key)) !== null) return [];
  const step = stepJob("run.external-review", threadKey, head);
  const dedupeKey = `${step.dedupeKey}:${LATE_LOOK}`;
  const queued = await deps.jobs.list({ threadKey, states: ["queued"], kinds: [step.kind] });
  if (queued.some((job) => job.dedupeKey === dedupeKey)) return [];
  return [{ ...step, dedupeKey, payload: { ...step.payload, [LATE_LOOK]: true }, availableAt }];
}

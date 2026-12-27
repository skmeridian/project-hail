import { createHash } from "node:crypto";

import type { HandlerContext, Job, NewJob } from "../../core/types.js";
import type { CodeHost, RepoRef } from "../../forge/types.js";
import { writeModeOf } from "../../forge/writeGuard.js";
import type { GateDecision } from "../gate/evaluate.js";

import type { HandlerDeps } from "./deps.js";
import type { GateFacts } from "./gateFacts.js";
import { reviewAtHead } from "./reviewAtHead.js";
import type { StageDeps, StageTarget } from "./stageKit.js";
import { stepJob } from "./stages.js";

/** Effect kind: an advisory answer sent the thread to the fixer. Key `<commit>:<mode>`, detail `{ job }`. */
export const ADVISORY_FIX_EFFECT = "external-advisory-fix";

/** Effect kind: the gate handed open threads to a look before it stopped at them. Key `<commit>:<mode>:<threads>`, detail `{ job }`. */
export const THREADS_FIRST_EFFECT = "gate-threads-first";
/** Reason of a gate job that leaves open threads to the fixer first. */
export const THREADS_FIRST = "threads-to-fixer";

/** Payload field of a look for the late answer of an advisory reviewer. */
const LATE_LOOK = "late";
/** Payload field of such a look that the gate asked for: it goes back there when there is nothing to fix. */
const FROM_GATE = "fromGate";

/** Whether a job only looks for a late answer. */
export const isLateLook = (job: Pick<Job, "payload">): boolean => job.payload[LATE_LOOK] === true;

/** Whether the gate waits for the result of this look. */
export const isFromGate = (job: Pick<Job, "payload">): boolean => job.payload[FROM_GATE] === true;

/** Whether a job carries nothing: when such a look finds nothing, it ends without a next step. */
export const mayEndTheThread = (job: Pick<Job, "payload">): boolean =>
  isLateLook(job) && !isFromGate(job);

/** The one fix round for a commit, and apart from that of shadow mode, which stands for no live one. */
const keyOf = (host: CodeHost, repo: RepoRef, head: string): string =>
  `${head}:${writeModeOf(host, repo)}`;

/**
 * Whether this job may send the thread to the fixer for an advisory answer.
 *
 * Invariant: at most one job does for a commit. An advisory finding that the
 * fixer declined still stands, and would otherwise start it again and again.
 * The same job repeated after a crash gets the same answer. Asked last, so
 * that a round which a limit stopped is not spent. A trusted retry gives a
 * round that was never answered out again (`reopenAdvisoryRound`).
 */
export async function takeAdvisoryFix(
  deps: Pick<HandlerDeps, "effects">,
  ctx: Pick<HandlerContext, "job">,
  { host, repo }: { readonly host: CodeHost; readonly repo: RepoRef },
  head: string,
): Promise<boolean> {
  const { threadKey, id } = ctx.job;
  const key = keyOf(host, repo, head);
  // Bound to the head, so that a retry can clear it.
  const held = await deps.effects.reserve(threadKey, ADVISORY_FIX_EFFECT, key, head);
  if (!held.reserved && held.existing.state === "confirmed") {
    return held.existing.detail?.["job"] === id;
  }
  await deps.effects.confirm(threadKey, ADVISORY_FIX_EFFECT, key, { job: id });
  return true;
}

/**
 * Gives the fix round of this commit out again when a person asks for another
 * try and the fixer never answered in it: a budget refused it, or it ended
 * without a result. An answered round stays spent: the reasons stand in the
 * threads, and a person has to look at them.
 */
export async function reopenAdvisoryRound(
  deps: Pick<HandlerDeps, "effects">,
  threadKey: string,
  head: string,
): Promise<void> {
  const answered = await deps.effects.list(ADVISORY_ANSWERED_EFFECT, { threadKey });
  if (answered.some(({ key }) => key.startsWith(`${head}:`))) return;
  await deps.effects.clearHead(threadKey, ADVISORY_FIX_EFFECT, head);
}

/** Effect kind: the fixer answered in that round. Key as for {@link ADVISORY_FIX_EFFECT}. */
export const ADVISORY_ANSWERED_EFFECT = "external-advisory-answered";

/**
 * Whether the fix round for an advisory answer was given out at this commit and
 * is not answered yet. Read from the records, not from the job: a fixer job
 * that another one replaces takes nothing over from its payload.
 */
export async function advisoryRoundOpen(
  deps: Pick<HandlerDeps, "effects">,
  { host, repo }: { readonly host: CodeHost; readonly repo: RepoRef },
  threadKey: string,
  head: string,
): Promise<boolean> {
  const key = keyOf(host, repo, head);
  if ((await deps.effects.get(threadKey, ADVISORY_FIX_EFFECT, key)) === null) return false;
  return (await deps.effects.get(threadKey, ADVISORY_ANSWERED_EFFECT, key)) === null;
}

/** Records that the fixer answered in the round for an advisory answer. */
export function endAdvisoryRound(
  deps: Pick<HandlerDeps, "effects">,
  { host, repo }: { readonly host: CodeHost; readonly repo: RepoRef },
  threadKey: string,
  head: string,
): Promise<unknown> {
  return deps.effects.record(threadKey, ADVISORY_ANSWERED_EFFECT, keyOf(host, repo, head), {});
}

/** Whether a fixer of this thread is queued or at work. */
export async function fixerAtWork(
  deps: Pick<HandlerDeps, "jobs">,
  { job }: Pick<HandlerContext, "job">,
): Promise<boolean> {
  const states = ["queued", "claimed"] as const;
  const { threadKey } = job;
  return (await deps.jobs.list({ threadKey, states, kinds: ["run.fixer"] })).length > 0;
}

/** Whether the internal review of the head is over and asks the fixer for nothing itself. */
export async function internalReviewDone(
  deps: Pick<StageDeps, "stages" | "verdicts">,
  target: Pick<StageTarget, "host" | "pr" | "pull" | "repo">,
  threadKey: string,
): Promise<boolean> {
  const { internal } = deps.stages(target.repo);
  if (internal === "off") return true;
  const own = await reviewAtHead(deps.verdicts, target, target.pull, threadKey);
  return own !== null && (internal === "advisory" || own.verdict === "pass");
}

/**
 * The look for the answer of an advisory reviewer that came after the wait for
 * it had ended. The gate has parked by then, and nothing else would take the
 * findings to the fixer.
 *
 * Invariants:
 * - Anybody may write comments and reviews, so at most one look is queued, a
 *   queued one is never put off by a later event, and one starts at most every
 *   `gapMs`.
 * - Empty while the thread still waits for the answer, or a review step is
 *   queued: that step takes the answer, and two would start two rounds.
 * - Empty once the commit had its fix round, and where the repository has
 *   advisory findings only recorded.
 *
 * @param at When it looks: events of the same kind are gathered first.
 */
export async function lookForLateAnswer(
  deps: Pick<HandlerDeps, "effects" | "forges" | "jobs" | "stages" | "threads" | "waits">,
  scope: {
    readonly repo: RepoRef;
    readonly settings: Pick<ReturnType<HandlerDeps["settingsFor"]> & object, "fixesAdvisory">;
  },
  threadKey: string,
  at: number,
  gapMs: number,
): Promise<NewJob[]> {
  if (scope.settings.fixesAdvisory !== true) return [];
  if (deps.stages(scope.repo).external !== "advisory") return [];
  const head = (await deps.threads.get(threadKey))?.headSha ?? null;
  if (head === null) return [];
  const key = keyOf(deps.forges.get(scope.repo.forgeId), scope.repo, head);
  if ((await deps.effects.get(threadKey, ADVISORY_FIX_EFFECT, key)) !== null) return [];
  const waits = await deps.waits.list(threadKey);
  if (waits.some((wait) => wait.followUp?.kind === "run.external-review")) return [];
  const step = stepJob("run.external-review", threadKey, head);
  const dedupeKey = `${step.dedupeKey}:${LATE_LOOK}`;
  // The jobs last: a wait that ends in between has handed its step over by now.
  const known = await deps.jobs.list({ threadKey, kinds: [step.kind], limit: 20 });
  if (known.some(({ state }) => state === "queued")) return [];
  const looks = known.filter((job) => job.dedupeKey === dedupeKey);
  const last = Math.max(0, ...looks.map(({ finishedAt }) => finishedAt?.getTime() ?? 0));
  const availableAt = new Date(Math.max(at, last + gapMs));
  return [{ ...step, dedupeKey, payload: { ...step.payload, [LATE_LOOK]: true }, availableAt }];
}

/**
 * What the gate leaves to others before it tells a person about open review
 * threads: the jobs to queue, or null when it stops as usual.
 *
 * An event wakes the gate and the look for a late answer together. Whichever
 * runs first, a person is told only what the fixer left open.
 *
 * Invariants:
 * - Only where the fixer answers advisory findings and one of the open threads
 *   is the external reviewer's.
 * - Nothing is queued while a fixer is queued or at work: every end of it leads
 *   on to the gate, a review or a notice.
 * - Once for a commit and its open threads. The look comes back to the gate, and
 *   the second time the gate stops there. A job repeated after a crash is not a second time.
 */
export async function fixedBeforeThreads(
  deps: Pick<HandlerDeps, "effects" | "jobs" | "stages">,
  ctx: Pick<HandlerContext, "job">,
  target: Pick<StageTarget, "host" | "repo" | "settings">,
  { threadKey, head }: { readonly threadKey: string; readonly head: string },
  decision: GateDecision,
  facts: Pick<GateFacts, "snapshot">,
): Promise<readonly NewJob[] | null> {
  const { settings, host, repo } = target;
  if (decision.kind !== "refuse" || decision.blocker.reason !== "threads-unresolved") return null;
  if (settings.fixesAdvisory !== true || deps.stages(repo).external !== "advisory") return null;
  const { threads } = facts.snapshot;
  const open = threads.ok ? threads.value.filter(({ resolved }) => !resolved) : [];
  const theirs = settings.externalReviewerIds;
  if (!open.some(({ author }) => author?.id !== undefined && theirs.includes(author.id))) {
    return null;
  }
  if (await fixerAtWork(deps, ctx)) return [];
  const at = keyOf(host, repo, head);
  if ((await deps.effects.get(threadKey, ADVISORY_FIX_EFFECT, at)) !== null) return null;
  const ids = open.map(({ id }) => id).sort();
  const key = `${at}:${createHash("sha256").update(ids.join("\n")).digest("hex").slice(0, 16)}`;
  await deps.effects.record(threadKey, THREADS_FIRST_EFFECT, key, { job: ctx.job.id });
  const row = await deps.effects.get(threadKey, THREADS_FIRST_EFFECT, key);
  if (row?.detail?.["job"] !== ctx.job.id) return null;
  const step = stepJob("run.external-review", threadKey, head);
  const payload = { ...step.payload, [LATE_LOOK]: true, [FROM_GATE]: true };
  return [{ ...step, dedupeKey: `${step.dedupeKey}:${LATE_LOOK}:gate`, payload }];
}

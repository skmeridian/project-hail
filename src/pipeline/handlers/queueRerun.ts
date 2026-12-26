import type { JsonObject } from "../../core/types.js";
import { isHostError } from "../../forge/types.js";
import { decideRerun } from "../merge/rerun.js";
import type { RerunNote } from "../merge/rerun.js";

import { effect, isDone, recordFact, standingRow } from "./effect.js";
import type { EffectKey } from "./effect.js";
import { attempt } from "./gateFacts.js";
import { holdsInForce } from "./holds.js";
import { QUEUE_FAILURE_EFFECT } from "./mergeIo.js";
import { readNewComments } from "./newComments.js";
import { QUEUE_POLL_MS, ended, later, replan, storeMergeState, tell } from "./mergeRun.js";
import type { MergeRun } from "./mergeRun.js";
import { ConsentWithdrawnError, readConsentOrRetry, requireConsent } from "./post.js";
import { DETAIL_CHARS_WITH_RERUN, evictionText, readEviction } from "./queueEviction.js";
import type { StageOutcome } from "./stageKit.js";
import { ownershipLost } from "./shared.js";

/**
 * Effect kind of one round of re-runs: key = `<head>:<n>`, detail
 * `{ batch, runs, attempts, at }`. Written before anything is sent, so a round counts
 * even when nothing came of it. A retry command does not clear it.
 */
export const QUEUE_RERUN_ROUND_EFFECT = "queue-rerun-round";
/** Effect kind of starting one run again: key = `<head>:<n>:<run>`. */
export const QUEUE_RERUN_EFFECT = "queue-rerun";

const EVICTED = "queue-evicted";
/** Reason of the wait (`thread_wait`) for checks that run again. */
export const QUEUE_RERUN_WAIT = "queue-rerun";

interface Round {
  readonly n: number;
  readonly batch: string;
  readonly runs: readonly string[];
  /** By run: how often it had been started before this round, where the code host says so. */
  readonly attempts: Readonly<Record<string, number>>;
  readonly at: Date;
}

/** Reads the rounds recorded for this head, oldest first. */
async function readRounds(run: MergeRun): Promise<readonly Round[]> {
  const { deps, scope, threadKey, head } = run;
  const rounds: Round[] = [];
  for (let n = 1; ; n += 1) {
    const key = `${head}:${String(n)}`;
    const row = await standingRow(deps, scope, {
      ...{ threadKey, kind: QUEUE_RERUN_ROUND_EFFECT, key, head },
    });
    if (row === null) return rounds;
    const { batch, runs, attempts, at } = row.detail ?? {};
    rounds.push({
      n,
      batch: typeof batch === "string" ? batch : "",
      runs: Array.isArray(runs) ? runs.filter((id): id is string => typeof id === "string") : [],
      attempts: Object.fromEntries(
        Object.entries(attempts ?? {}).filter(
          (one): one is [string, number] => typeof one[1] === "number",
        ),
      ),
      at: new Date(typeof at === "string" ? at : 0),
    });
  }
}

/** How often each of the runs was started up to now, where the code host says so. */
async function attemptsOf(
  { scope: { host, repo } }: MergeRun,
  headSha: string,
  ids: readonly string[],
): Promise<Record<string, number>> {
  const read = await attempt(async () => (await host.ci?.list(repo, { headSha })) ?? []);
  const attempts: Record<string, number> = {};
  for (const { id, runAttempt } of read.ok ? read.value : []) {
    if (ids.includes(id) && runAttempt !== undefined)
      attempts[id] = Math.max(attempts[id] ?? 0, runAttempt);
  }
  return attempts;
}

/** Whether anything holds back a write for a merge right now. Unreadable counts as held back. */
async function withheld(run: MergeRun): Promise<boolean> {
  const { deps, scope, threadKey, head } = run;
  const stopped = await attempt(() => deps.facts.killSwitch());
  if (!stopped.ok || stopped.value) return true;
  const held = await attempt(async () => {
    const pull = await scope.host.prs.get(scope.pr);
    const comments = await scope.host.comments.list({ kind: "pr", ...scope.pr });
    const read = Promise.resolve(comments);
    const { byCommand, inBody } = await holdsInForce(deps, scope, threadKey, pull, read);
    if (byCommand.length + inBody.length > 0) return true;
    // An `off` counts before its job ran, as for the entry in the queue.
    return (await readNewComments(deps, scope, threadKey, head, comments)).off;
  });
  if (!held.ok || held.value) return true;
  return !(await readConsentOrRetry(deps, scope.pr)).granted;
}

/**
 * Starts the runs of a recorded round again, each at most once.
 *
 * Invariants: the operator's stop, the holds, a new `off`, consent and
 * ownership are read right before each request, in that order; a request whose
 * outcome is unknown is settled by reading the run, not by sending it again; in
 * shadow mode nothing is sent and each request is recorded as held back.
 *
 * @returns whether the runs were started, now or before.
 */
async function send(run: MergeRun, round: Round): Promise<boolean> {
  const { deps, ctx, scope, threadKey, head } = run;
  const { host, repo } = scope;
  const reruns = host.ciReruns;
  let started = true;
  for (const id of round.runs) {
    const key: EffectKey = {
      ...{ threadKey, kind: QUEUE_RERUN_EFFECT, key: `${head}:${String(round.n)}:${id}`, head },
    };
    if (await isDone(deps, scope, key)) continue;
    if (reruns === undefined || (await withheld(run))) return false;
    const going = async (): Promise<{ happened: boolean }> => {
      const runs = (await host.ci?.list(repo, { headSha: round.batch })) ?? [];
      // One that has ended again is told by its number, which is higher than before.
      const before = round.attempts[id] ?? Number.POSITIVE_INFINITY;
      const again = runs.some(
        (one) => one.id === id && (one.status !== "completed" || (one.runAttempt ?? 0) > before),
      );
      return { happened: again };
    };
    try {
      const { status } = await effect(
        ...([deps, ctx, scope, key] as const),
        () => reruns.rerun(repo, id, { failedOnly: true }),
        going,
        () => requireConsent(deps, scope.pr),
      );
      if (status === "not-owned") throw ownershipLost();
      ctx.log.event("merge.queue-rerun", { head, round: round.n, status });
      if (status === "shadowed") started = false;
    } catch (error) {
      if (error instanceof ConsentWithdrawnError) return false;
      // The code host said no, for example because the permission is missing. Asking again is useless.
      if (!isHostError(error) || error.retryClass !== "fatal") throw error;
      ctx.log.event("merge.queue-rerun", { head, round: round.n, status: error.kind });
      return false;
    }
  }
  return started;
}

const LOOKED_OUTSIDE = "It looks like a problem of the network or of the CI system.";

/** What the notice says about re-runs, after what failed. Pure. */
export function rerunText(note: RerunNote, why: string, rounds: number): string {
  switch (note) {
    case "none":
      return why;
    case "passed":
      return `The merge queue removed the pull request because checks failed. ${LOOKED_OUTSIDE} Hail ran them again and they passed. The pull request is not in the queue any more.`;
    case "again":
      return `${why} Hail ran the failed checks again (${String(rounds)}x) and they failed again.`;
    case "unfinished":
      return `${why} ${LOOKED_OUTSIDE} Hail asked for another run, and no result could be read in time.`;
    case "unavailable":
      return `${why} ${LOOKED_OUTSIDE} Hail did not run the checks again: it is not set up for that here, or something held it back.`;
  }
}

/** The one notice of an eviction, from its record. Queued twice it is still posted once. */
function tellEviction(run: MergeRun, told: JsonObject): StageOutcome {
  const { retry } = run.scope.settings.tags;
  const why = typeof told["why"] === "string" ? told["why"] : "";
  const actions = [
    ...(told["passed"] === true
      ? []
      : ["Fix what the queue rejected and push a new commit, or merge by hand."]),
    // On its own, so that it can be left out where a limit would stop the retry.
    `Comment \`${retry}\` to queue this commit once more.`,
  ];
  return ended(EVICTED, "the merge queue rejected the pull request", [
    tell(run, EVICTED, why, actions),
  ]);
}

/**
 * Deals with a head that the merge queue let go of: runs its checks again
 * where they failed outside the code, waits for them, and tells it once.
 *
 * Invariants:
 * - The failure is recorded for the head first, so whatever follows, the head
 *   is not queued again by itself.
 * - While it waits, the wait is stored with its end (`thread_wait`), the
 *   merge record says since when (`waitingSince`), and a job looks again now
 *   and then. When no worker did, the end of the wait queues that job. A
 *   worker that restarts goes on from there, and the wait keeps its end.
 * - Exactly one notice, when the wait is over or there is nothing to wait for.
 *
 * @param waitingSince Start of the wait, when this is a later look.
 */
export async function followEviction(
  run: MergeRun,
  enqueuedAt: string,
  waitingSince: string | null,
): Promise<StageOutcome> {
  const { deps, scope, threadKey, head } = run;
  await deps.effects.reserve(threadKey, QUEUE_FAILURE_EFFECT, head, head);
  await deps.effects.confirm(threadKey, QUEUE_FAILURE_EFFECT, head, { reason: EVICTED });

  const facts = await readEviction(run, enqueuedAt);
  const rounds = await readRounds(run);
  // Those that ran this commit of the queue again. While Hail waits for one, a failed read does not
  // make it forget that.
  const here = rounds.filter(({ batch }) =>
    facts.batchSha === undefined ? waitingSince !== null : batch === facts.batchSha,
  );
  const last = here.at(-1);
  const now = deps.clock.now();
  const bounds = deps.facts.queueRerun?.(scope.repo) ?? { maxRounds: 0, waitMs: 0 };
  const since = waitingSince === null ? null : new Date(waitingSince);
  const startWait = async (): Promise<void> => {
    // The wait has one end, counted from its start. When no worker looks before that, the end wakes one.
    const start = since ?? now;
    const until = new Date(start.getTime() + bounds.waitMs);
    const { kind, payload } = later(run, 0);
    await deps.waits.wait(threadKey, head, QUEUE_RERUN_WAIT, ["command", "push"], until, {
      onExpiry: "resume",
      followUp: { kind, payload },
    });
    const detail = { enqueuedAt, waitingSince: start.toISOString() };
    await storeMergeState(run, "queue", "evicted", detail);
  };
  const wait = async (): Promise<StageOutcome> => {
    await startWait();
    return ended("queue-rerun", "waits for checks that run again", [later(run, QUEUE_POLL_MS)]);
  };
  const finish = async (step: RerunNote, ran = here.length): Promise<StageOutcome> => {
    // Checks that did run again are never said to have not.
    const note = step === "unavailable" && ran > 0 ? "again" : step;
    const failure = evictionText(facts, ...(note === "none" ? [] : [DETAIL_CHARS_WITH_RERUN]));
    const why = rerunText(note, failure, ran);
    // The text goes into the record, so a job that ends before its notice is queued can tell it again.
    const told: JsonObject = { why, passed: note === "passed" };
    await storeMergeState(run, "queue", "evicted", told);
    await deps.waits.clear(threadKey);
    return tellEviction(run, told);
  };

  // A round that a crash cut short is finished before anything is decided on its results.
  if (last !== undefined && !(await send(run, last))) {
    return finish("unavailable", here.length - 1);
  }
  const step = decideRerun({
    ...{ reason: facts.reason, failed: facts.failed, running: facts.running },
    ...{ rounds: rounds.length, lastAt: last?.at ?? null, since, now },
    settings: { ...bounds, possible: scope.host.ciReruns !== undefined },
  });
  if (step.kind === "wait") return wait();
  if (step.kind === "tell") return finish(step.note);
  if (facts.batchSha === undefined || (await withheld(run))) return finish("unavailable");
  // Before anything is sent, so a job that ends in between goes on with the wait.
  await startWait();
  const attempts = await attemptsOf(run, facts.batchSha, step.runs);
  const round: Round = {
    ...{ n: rounds.length + 1, batch: facts.batchSha, runs: step.runs },
    ...{ attempts, at: now },
  };
  await recordFact(
    deps,
    scope,
    {
      ...{ threadKey, kind: QUEUE_RERUN_ROUND_EFFECT, head },
      key: `${head}:${String(round.n)}`,
    },
    { batch: round.batch, runs: [...round.runs], attempts, at: now.toISOString() },
  );
  return (await send(run, round)) ? wait() : finish("unavailable");
}

/**
 * A later look at an eviction. One that was told is told again from its
 * record, which posts nothing new. For one that waits for a re-run, the pull
 * request is read first: whatever happened to it comes before the wait.
 *
 * @param settle Reads what happened when the pull request was merged.
 */
export async function resumeEviction(
  run: MergeRun,
  detail: JsonObject,
  settle: () => Promise<StageOutcome>,
): Promise<StageOutcome> {
  const { scope, head } = run;
  const { enqueuedAt, waitingSince } = detail;
  if (waitingSince === undefined) {
    return { ...tellEviction(run, detail), reason: "merge-already-done" };
  }
  const pr = await attempt(() => scope.host.prs.get(scope.pr));
  const again = (why: string): StageOutcome =>
    ended("queue-rerun", why, [later(run, QUEUE_POLL_MS)]);
  if (!pr.ok) return again("the pull request could not be read");
  const { state, headSha } = pr.value;
  if (state === "merged") return settle();
  if (state === "closed") return ended("merge-queue-closed", "closed without merging");
  if (headSha !== head) return replan(run, headSha, "head-moved");
  const entry = await attempt(async () => (await scope.host.mergeQueue?.entry(scope.pr)) ?? null);
  if (!entry.ok) return again("the queue entry could not be read");
  // Hail never queues this head again by itself, so an entry is somebody else's. It is not recorded
  // as Hail's, which would let Hail take it out; only what becomes of it is looked at.
  if (entry.value !== null) return again("somebody queued the pull request again");
  return followEviction(
    run,
    typeof enqueuedAt === "string" ? enqueuedAt : "",
    typeof waitingSince === "string" ? waitingSince : null,
  );
}

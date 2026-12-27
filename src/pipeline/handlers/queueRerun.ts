import type { JsonObject, NewJob } from "../../core/types.js";
import { isHostError } from "../../forge/types.js";
import type { PipelineRun } from "../../forge/types.js";
import { decideRerun } from "../merge/rerun.js";
import type { RerunNote } from "../merge/rerun.js";

import { effect, EffectUnsettledError, isDone, recordFact, standingRow } from "./effect.js";
import type { EffectKey } from "./effect.js";
import { attempt } from "./gateFacts.js";
import { holdsInForce } from "./holds.js";
import { QUEUE_FAILURE_EFFECT } from "./mergeIo.js";
import { readNewComments } from "./newComments.js";
import { QUEUE_POLL_MS, ended, later, replan, storeMergeState, tell } from "./mergeRun.js";
import type { MergeRun } from "./mergeRun.js";
import { ConsentWithdrawnError, readConsentOrRetry, requireConsent } from "./post.js";
import { requireAbsent } from "./postAbsent.js";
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
  /** The attempts of each run before anything was sent, by its id. Missing where the code host does not count them. */
  readonly attempts: Readonly<Record<string, number>>;
  readonly at: Date;
}

/** The numbers in a stored object; anything else in it is left out. Pure. */
function numbersIn(stored: unknown): Record<string, number> {
  if (typeof stored !== "object" || stored === null) return {};
  return Object.fromEntries(
    Object.entries(stored).filter((entry): entry is [string, number] => {
      return typeof entry[1] === "number";
    }),
  );
}

/**
 * How often the runs behind `id` were started, or undefined when the code host
 * does not count. Several runs can share an id; their sum grows with each start. Pure.
 */
function attemptsOf(runs: readonly PipelineRun[], id: string): number | undefined {
  const counts = runs.flatMap((one) => (one.id === id ? [one.attempt] : []));
  if (counts.length === 0) return undefined;
  return counts.reduce(
    (sum, one) => (sum === undefined || one === undefined ? undefined : sum + one),
    0,
  );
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
      attempts: numbersIn(attempts),
      at: new Date(typeof at === "string" ? at : 0),
    });
  }
}

/** That a re-run did not go out, with the jobs to queue for it. */
type HeldBack = readonly NewJob[];
const NO_JOBS: HeldBack = [];

/**
 * Whether anything holds back a write for a merge right now; null when nothing
 * does. Unreadable counts as held back. Commands whose event got lost come
 * with their jobs, as in the gate and in the look at the queue.
 */
async function withheld(run: MergeRun): Promise<HeldBack | null> {
  const { deps, scope, threadKey, head } = run;
  const stopped = await attempt(() => deps.facts.killSwitch());
  if (!stopped.ok || stopped.value) return NO_JOBS;
  const held = await attempt(async () => {
    const pull = await scope.host.prs.get(scope.pr);
    const comments = await scope.host.comments.list({ kind: "pr", ...scope.pr });
    const read = Promise.resolve(comments);
    const { byCommand, inBody } = await holdsInForce(deps, scope, threadKey, pull, read);
    const news = readNewComments(deps, scope, threadKey, head, comments);
    if (byCommand.length + inBody.length > 0) {
      // The hold is certain, also when the commands cannot be read.
      return news.then(({ jobs }) => jobs).catch(() => NO_JOBS);
    }
    // An `off` counts before its job ran, as for the entry in the queue.
    const { off, jobs } = await news;
    return off ? jobs : null;
  });
  if (!held.ok) return NO_JOBS;
  if (held.value !== null) return held.value;
  return (await readConsentOrRetry(deps, scope.pr)).granted ? null : NO_JOBS;
}

/**
 * Starts the runs of a recorded round again, each at most once.
 *
 * Invariants: the operator's stop, the holds, a new `off`, consent and
 * ownership are read right before each request, in that order; a request whose
 * outcome is unknown is settled by reading the run, not by sending it again: it
 * was taken when the run is going or has more attempts than the round recorded,
 * so one that finished in the meantime is not started twice, and only two
 * spaced reads prove that it was not ({@link requireAbsent}). Without the
 * attempts of the run they prove nothing, and it is not sent again; in shadow mode
 * nothing is sent and each request is recorded as held back.
 *
 * @returns null when the runs were started, now or before.
 */
async function send(run: MergeRun, round: Round): Promise<HeldBack | null> {
  const { deps, ctx, scope, threadKey, head } = run;
  const { host, repo } = scope;
  const reruns = host.ciReruns;
  let shadowed = false;
  for (const id of round.runs) {
    const key: EffectKey = {
      ...{ threadKey, kind: QUEUE_RERUN_EFFECT, key: `${head}:${String(round.n)}:${id}`, head },
    };
    if (await isDone(deps, scope, key)) continue;
    if (reruns === undefined) return NO_JOBS;
    const held = await withheld(run);
    if (held !== null) return held;
    const going = async (): Promise<{ happened: boolean }> => {
      const runs = (await host.ci?.list(repo, { headSha: round.batch })) ?? [];
      const [before, after] = [round.attempts[id], attemptsOf(runs, id)];
      const more = before !== undefined && after !== undefined && after > before;
      const running = runs.some((one) => one.id === id && one.status !== "completed");
      // One read may be behind: that the request never arrived takes two, as for a comment.
      if (!more && !running) await requireAbsent(deps, key);
      // Without both counts nothing says whether the run was started again.
      const counted = before !== undefined && after !== undefined;
      if (!running && !counted) throw new EffectUnsettledError(key.kind);
      return { happened: more || running };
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
      if (status === "shadowed") shadowed = true;
    } catch (error) {
      if (error instanceof ConsentWithdrawnError) return NO_JOBS;
      if (error instanceof EffectUnsettledError) {
        ctx.log.event("merge.queue-rerun", { head, round: round.n, status: "unknown" });
        return NO_JOBS;
      }
      // The code host said no, for example because the permission is missing. Asking again is useless.
      if (!isHostError(error) || error.retryClass !== "fatal") throw error;
      ctx.log.event("merge.queue-rerun", { head, round: round.n, status: error.kind });
      return NO_JOBS;
    }
  }
  return shadowed ? NO_JOBS : null;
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
function tellEviction(run: MergeRun, told: JsonObject, jobs: HeldBack = NO_JOBS): StageOutcome {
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
    ...jobs,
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
  const finish = async (
    step: RerunNote,
    ran = here.length,
    jobs: HeldBack = NO_JOBS,
  ): Promise<StageOutcome> => {
    // Checks that did run again are never said to have not.
    const note = step === "unavailable" && ran > 0 ? "again" : step;
    const failure = evictionText(facts, ...(note === "none" ? [] : [DETAIL_CHARS_WITH_RERUN]));
    const why = rerunText(note, failure, ran);
    // The text goes into the record, so a job that ends before its notice is queued can tell it again.
    const told: JsonObject = { why, passed: note === "passed" };
    await storeMergeState(run, "queue", "evicted", told);
    await deps.waits.clear(threadKey);
    return tellEviction(run, told, jobs);
  };

  // A round that a crash cut short is finished before anything is decided on its results.
  if (last !== undefined) {
    const held = await send(run, last);
    if (held !== null) return finish("unavailable", here.length - 1, held);
  }
  const step = decideRerun({
    ...{ reason: facts.reason, failed: facts.failed, running: facts.running },
    ...{ rounds: rounds.length, lastAt: last?.at ?? null, since, now },
    settings: { ...bounds, possible: scope.host.ciReruns !== undefined },
  });
  if (step.kind === "wait") return wait();
  if (step.kind === "tell") return finish(step.note);
  const batch = facts.batchSha;
  if (batch === undefined) return finish("unavailable");
  const held = await withheld(run);
  if (held !== null) return finish("unavailable", here.length, held);
  const known = await attempt(
    async () => (await scope.host.ci?.list(scope.repo, { headSha: batch })) ?? [],
  );
  // Without them a lost answer could not be settled, so nothing is sent yet.
  if (!known.ok) return wait();
  const attempts: Record<string, number> = {};
  for (const id of step.runs) {
    const count = attemptsOf(known.value, id);
    if (count !== undefined) attempts[id] = count;
  }
  // Before anything is sent, so a job that ends in between goes on with the wait.
  await startWait();
  const round: Round = { n: rounds.length + 1, batch, runs: step.runs, attempts, at: now };
  await recordFact(
    deps,
    scope,
    {
      ...{ threadKey, kind: QUEUE_RERUN_ROUND_EFFECT, head },
      key: `${head}:${String(round.n)}`,
    },
    { batch, runs: [...round.runs], attempts, at: now.toISOString() },
  );
  const refused = await send(run, round);
  return refused === null ? wait() : finish("unavailable", here.length, refused);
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

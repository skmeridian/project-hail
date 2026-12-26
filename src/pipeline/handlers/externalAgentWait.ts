/**
 * How long a review by a local agent is held up by a pause that ends by
 * itself. Its job waits in the queue like any other; the external stage reads
 * the end of the pause here, so that its own limits do not run meanwhile.
 */
import type { JsonObject } from "../../core/types.js";
import { describeEffect, markDone, standingRow } from "./effect.js";
import type { EffectKey } from "./effect.js";
import type { StageDeps, StageTarget } from "./stageKit.js";

/**
 * Effect kind of the pause a requested review waits for: key
 * `<reviewer>:<head>:<attempt>`, detail `{ until }`. Under the head alone it
 * holds how often and how long the reviews of that commit were paused.
 */
export const AGENT_WAIT_EFFECT = "external-agent-wait";

/** One request to a local agent, at one head. */
interface Request {
  readonly threadKey: string;
  readonly head: string;
  readonly reviewerId: string;
  readonly attempt: number;
}

const keyOf = ({ threadKey, head, reviewerId, attempt }: Request): EffectKey => ({
  threadKey,
  kind: AGENT_WAIT_EFFECT,
  key: `${reviewerId}:${head}:${String(attempt)}`,
  head,
});

/** How often and how long the external review of one commit was paused. */
export interface PauseTally {
  readonly pauses: number;
  /** When the first pause was met. */
  readonly since: Date;
  /** Time spent in pauses, the current one up to now. The time between two pauses is not in it. */
  readonly pausedMs: number;
}

/** After so many pauses at one commit, or so much paused time, people are told. */
const TELL_AFTER = { pauses: 3, pausedMs: 48 * 60 * 60_000 } as const;

/** Whether a pull request has waited so long that people are told what it waits for. Pure. */
export function isLongWait({ pauses, pausedMs }: PauseTally): boolean {
  return pauses >= TELL_AFTER.pauses || pausedMs >= TELL_AFTER.pausedMs;
}

/** What the row of one commit holds. Times are milliseconds since the epoch. */
interface Tallied {
  readonly pauses: number;
  readonly since: number;
  /** When the current pause was met, and when it ends. */
  readonly began: number;
  readonly until: number;
  /** The length of the pauses before it. */
  readonly before: number;
}

function talliedIn(detail: JsonObject | null | undefined): Tallied | null {
  const { pauses, since, began, until, before } = detail ?? {};
  return typeof pauses === "number" &&
    typeof since === "number" &&
    typeof began === "number" &&
    typeof until === "number" &&
    typeof before === "number"
    ? { pauses, since, began, until, before }
    : null;
}

/**
 * The tally after a look at `now` that met a pause until `until`. Pure.
 *
 * Invariant: however often jobs look during one pause, it counts once. A
 * pause that is met before the known one is over is the same pause, made longer.
 */
function tallied(earlier: Tallied | null, now: number, until: number): Tallied {
  if (earlier === null) return { pauses: 1, since: now, began: now, until, before: 0 };
  if (now < earlier.until) return { ...earlier, until: Math.max(until, earlier.until) };
  const before = earlier.before + (earlier.until - earlier.began);
  return { pauses: earlier.pauses + 1, since: earlier.since, began: now, until, before };
}

/**
 * Notes that the review of this request starts no sooner than `until`, and
 * counts the pause for the commit. The newest note stands.
 */
export async function noteAgentWait(
  deps: StageDeps,
  target: Pick<StageTarget, "host" | "repo">,
  request: Request,
  until: Date,
): Promise<PauseTally> {
  const note = async (key: EffectKey, detail: JsonObject): Promise<void> => {
    await markDone(deps, target, key, detail);
    // A job that comes back can meet a later pause: the row is there already then.
    await describeEffect(deps, target, key, detail);
  };
  await note(keyOf(request), { until: until.toISOString() });
  const { threadKey, head } = request;
  // Of the commit and not of a request or a reviewer: people are told once for all of them.
  const commit: EffectKey = { threadKey, kind: AGENT_WAIT_EFFECT, key: head, head };
  const now = deps.clock.now().getTime();
  const earlier = talliedIn((await standingRow(deps, target, commit))?.detail);
  const tally = tallied(earlier, now, until.getTime());
  await note(commit, { ...tally });
  const pausedMs = tally.before + (now - tally.began);
  return { pauses: tally.pauses, since: new Date(tally.since), pausedMs };
}

/** When the pause this request met last ends or ended, or null when it met none. */
export async function agentWaitEnd(
  deps: StageDeps,
  target: Pick<StageTarget, "host" | "repo">,
  request: Request,
): Promise<Date | null> {
  const until = (await standingRow(deps, target, keyOf(request)))?.detail?.["until"];
  const end = typeof until === "string" ? Date.parse(until) : Number.NaN;
  return Number.isNaN(end) ? null : new Date(end);
}

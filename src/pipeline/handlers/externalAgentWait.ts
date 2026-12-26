/**
 * How long a review by a local agent is held up by a pause that ends by
 * itself. Its job waits in the queue like any other; the external stage reads
 * the end of the pause here, so that its own limits do not run meanwhile.
 */
import { describeEffect, markDone, standingRow } from "./effect.js";
import type { EffectKey } from "./effect.js";
import type { StageDeps, StageTarget } from "./stageKit.js";

/** Effect kind of the pause a requested review waits for: key `<reviewer>:<head>:<attempt>`, detail `{ until }`. */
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

/** Notes that the review of this request starts no sooner than `until`. The newest note stands. */
export async function noteAgentWait(
  deps: StageDeps,
  target: Pick<StageTarget, "host" | "repo">,
  request: Request,
  until: Date,
): Promise<void> {
  const key = keyOf(request);
  const detail = { until: until.toISOString() };
  await markDone(deps, target, key, detail);
  // A job that comes back can meet a later pause: the row is there already then.
  await describeEffect(deps, target, key, detail);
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

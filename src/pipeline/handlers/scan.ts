import type { Handler, JsonObject, NewJob } from "../../core/types.js";
import type { PullRequest } from "../../forge/types.js";
import type { ScanInput } from "../gate/index.js";

import { ignore, isOutcome } from "./common.js";
import type { Scope } from "./common.js";
import { recordFact, standingRow } from "./effect.js";
import type { GateDeps } from "./gateFacts.js";
import { stepJob } from "./stages.js";
import { consentStop, openStage } from "./stageKit.js";
import type { StageOutcome } from "./stageKit.js";

/**
 * Effect kind of a scan that ended without a result for good: key
 * `<head>:<request>`, detail the outcome per scan, bound to the head, so a
 * trusted retry (`clearHead`) has the head scanned again.
 */
export const SCAN_ENDED_EFFECT = "scan-ended";
/** Log event of a scan job that ended without scanning. */
const EVENT = "scan.skipped";
/** When a scan that did not complete is tried again. After the last of these it has failed. */
const RETRY_AFTER_MS = [5 * 60_000, 15 * 60_000] as const;

const SCANS = ["secrets", "vulnerabilities"] as const;

/** The outcomes of both scans of one head. */
export interface ScanReading {
  readonly secrets: ScanInput;
  readonly vulnerabilities: ScanInput;
  /**
   * Names what has to be scanned: the base, the settings and, for a result
   * that is too old, which one. Equal for the reader and the scan of the same
   * thing. Absent when that could not be told; nothing is then pending.
   */
  readonly request?: string;
}

/** What the gate knows about both scans, and the scan it has to ask for. */
export interface ScanFacts extends ScanReading {
  /** The job to queue: a result is missing, and no job for this head waits or runs to make it. */
  readonly ask: NewJob | null;
}

/**
 * The job that scans one head. Unlike a step's, its key names the head: the
 * later try of a scan that failed must not hold back the first scan of a
 * newer head, which would be merged into it.
 */
function scanJob(threadKey: string, head: string, attempt = 1): NewJob {
  const job = stepJob("run.scan", threadKey, head);
  return {
    ...{ ...job, dedupeKey: `${threadKey}:run.scan:${head}` },
    ...(attempt > 1 ? { payload: { headSha: head, attempt } } : {}),
  };
}

const endedKey = (threadKey: string, head: string, request: string) => ({
  ...{ threadKey, kind: SCAN_ENDED_EFFECT, key: `${head}:${request}`, head },
});

/**
 * Reads the stored outcomes of both scans for the gate. Scans nothing.
 *
 * Invariants:
 * - A scan without a result is `pending`, or what its job recorded when it
 *   gave up. It is never clean.
 * - At most one scan job per head and request is asked for: not while one
 *   waits in the queue or runs, and not after one gave up. One whose worker
 *   died counts as running until the queue takes it back.
 */
export async function readScans(
  deps: GateDeps,
  scope: Pick<Scope, "host" | "repo">,
  threadKey: string,
  pull: PullRequest,
): Promise<ScanFacts> {
  const head = pull.headSha;
  const reading = await deps.facts.scans(pull);
  const { request } = reading;
  const isPending = (scan: ScanInput): boolean => scan.outcome === "pending";
  if (request === undefined || !SCANS.some((scan) => isPending(reading[scan]))) {
    return { ...reading, ask: null };
  }
  const ended = (await standingRow(deps, scope, endedKey(threadKey, head, request)))?.detail;
  const live = (
    await deps.jobs.list({ threadKey, states: ["queued", "claimed"], kinds: ["run.scan"] })
  ).find((job) => job.payload["headSha"] === head);
  const tried = live !== undefined && attemptOf(live.payload) > 1;
  const settled = (scan: ScanInput, recorded: unknown): ScanInput => {
    if (!isPending(scan)) return scan;
    if (recorded === "unreadable") return { ...scan, outcome: recorded, tried: true };
    return recorded === "not-scanned" ? { ...scan, outcome: recorded } : { ...scan, tried };
  };
  const secrets = settled(reading.secrets, ended?.["secrets"]);
  const vulnerabilities = settled(reading.vulnerabilities, ended?.["vulnerabilities"]);
  const missing = isPending(secrets) || isPending(vulnerabilities);
  const ask = missing && live === undefined ? scanJob(threadKey, head) : null;
  return { secrets, vulnerabilities, request, ask };
}

/** Which try of its head a job is. */
function attemptOf({ attempt }: JsonObject): number {
  return typeof attempt === "number" && attempt > 1 ? attempt : 1;
}

/**
 * The handler of `run.scan`: both security scans of the head, on a worker
 * with a workspace. The gate is a short job and only reads what this stores.
 *
 * Invariants:
 * - Nothing is scanned without ownership and consent, both read now, or
 *   for a head that is no longer the current one: the gate of the new head
 *   asks for its own scan.
 * - No notice comes from here. A scan that does not complete is tried again
 *   after a while, a limited number of times; then that is recorded, and the
 *   gate, which is woken, posts the one notice.
 * - The finished scan wakes the gate at once. A result that blocks does so
 *   without waiting for the other scan's next try.
 * - Results are stored behind the ownership fence, by the scan itself; a job
 *   that is repeated finds them and scans nothing.
 */
export function scanHandler(deps: GateDeps): Handler {
  return async (ctx): Promise<StageOutcome> => {
    const { threadKey, payload } = ctx.job;
    const target = await openStage(deps, ctx, EVENT);
    if (isOutcome(target)) return target;
    const withheld = await consentStop(deps, ctx, EVENT, target.pr);
    if (withheld !== null) return withheld;
    const { pull } = target;
    const head = pull.headSha;
    const moved = () =>
      ignore(ctx, EVENT, "head-moved", "the head moved; its push starts its own steps");
    if (payload["headSha"] !== head) return moved();
    const reading = await deps.facts.runScans(pull, {
      ...{ threadKey, jobId: ctx.job.id, signal: ctx.signal },
    });
    if (reading.secrets.head !== head || reading.vulnerabilities.head !== head) {
      return moved();
    }
    const outcomes = SCANS.map((scan) => reading[scan].outcome);
    const wake = stepJob("run.merge", threadKey, head);
    const failed = outcomes.includes("unreadable");
    const attempt = attemptOf(payload);
    const delay = RETRY_AFTER_MS[attempt - 1];
    if (failed && delay !== undefined) {
      const again: NewJob = {
        ...scanJob(threadKey, head, attempt + 1),
        availableAt: new Date(deps.clock.now().getTime() + delay),
      };
      return {
        ...{ kind: "done", reason: "scan-again", summary: "a scan did not complete" },
        followUps: outcomes.includes("blocked") ? [again, wake] : [again],
      };
    }
    const open = SCANS.filter((scan) => !["clean", "blocked"].includes(reading[scan].outcome));
    if (reading.request !== undefined && open.length > 0) {
      const detail = Object.fromEntries(open.map((scan) => [scan, reading[scan].outcome]));
      await recordFact(deps, target, endedKey(threadKey, head, reading.request), detail);
    }
    return failed
      ? { kind: "done", reason: "scan-failed", summary: "a scan failed", followUps: [wake] }
      : { kind: "done", reason: "scanned", summary: "the head was scanned", followUps: [wake] };
  };
}

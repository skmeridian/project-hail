import type { Handler, Job, JsonObject, NewJob } from "../../core/types.js";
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
 * Effect kind of a scan that ended without a result for good, detail the
 * outcome per scan. One that failed has the key `<head>`: another base does
 * not have it tried again. One that is not needed has `<head>:<request>`.
 * Bound to the head, so a trusted retry (`clearHead`) scans again.
 */
export const SCAN_ENDED_EFFECT = "scan-ended";
/** Effect kind of one failed try of a head's scans: key `<head>:<n>`, bound to the head. */
export const SCAN_TRY_EFFECT = "scan-try";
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
function scanJob(threadKey: string, head: string): NewJob {
  const job = stepJob("run.scan", threadKey, head);
  return { ...job, dedupeKey: `${threadKey}:run.scan:${head}` };
}

const tryKey = (threadKey: string, head: string, n: number) => ({
  ...{ threadKey, kind: SCAN_TRY_EFFECT, key: `${head}:${String(n)}`, head },
});

/**
 * How many tries in a row failed at this head, over all its scan jobs: a job
 * asked for because the base moved goes on counting.
 */
async function failedTries(
  deps: GateDeps,
  scope: Pick<Scope, "writes">,
  threadKey: string,
  head: string,
): Promise<number> {
  let tries = 0;
  while (
    tries <= RETRY_AFTER_MS.length &&
    (await standingRow(deps, scope, tryKey(threadKey, head, tries + 1))) !== null
  ) {
    tries += 1;
  }
  return tries;
}

const failedKey = (threadKey: string, head: string) => ({
  ...{ threadKey, kind: SCAN_ENDED_EFFECT, key: head, head },
});
const notNeededKey = (threadKey: string, head: string, request: string) => ({
  ...{ threadKey, kind: SCAN_ENDED_EFFECT, key: `${head}:${request}`, head },
});

/**
 * Reads the stored outcomes of both scans for the gate. Scans nothing.
 *
 * Invariants:
 * - A scan without a result is `pending`, or what its job recorded when it
 *   gave up. It is never clean.
 * - At most one scan job per head is asked for: not while one waits in the
 *   queue or runs, and not after one gave up, whatever the base. One whose
 *   worker died counts as running until the queue takes it back.
 */
export async function readScans(
  deps: GateDeps,
  scope: Pick<Scope, "writes">,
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
  const ended = {
    ...(await standingRow(deps, scope, notNeededKey(threadKey, head, request)))?.detail,
    ...(await standingRow(deps, scope, failedKey(threadKey, head)))?.detail,
  };
  const live = await liveScan(deps, threadKey, head);
  const tried = live !== undefined && (await failedTries(deps, scope, threadKey, head)) > 0;
  const settled = (scan: ScanInput, recorded: unknown): ScanInput => {
    if (!isPending(scan)) return scan;
    if (recorded === "unreadable") return { ...scan, outcome: recorded, tried: true };
    return recorded === "not-scanned" ? { ...scan, outcome: recorded } : { ...scan, tried };
  };
  const secrets = settled(reading.secrets, ended["secrets"]);
  const vulnerabilities = settled(reading.vulnerabilities, ended["vulnerabilities"]);
  const missing = isPending(secrets) || isPending(vulnerabilities);
  const ask = missing && live === undefined ? scanJob(threadKey, head) : null;
  return { secrets, vulnerabilities, request, ask };
}

/**
 * What a scan job that failed for good leaves behind instead of a notice: the
 * job that has the gate record it (`recordFailedScan`) and post the one
 * notice. Null for any other job, and for one that names no head.
 */
export function failedScanWake(job: Pick<Job, "kind" | "threadKey" | "payload">): NewJob | null {
  if (job.kind !== "run.scan") return null;
  const head = job.payload["headSha"];
  if (typeof head !== "string") return null;
  const gate = stepJob("run.merge", job.threadKey, head);
  // A key of its own: merged into a gate job that is queued already, the message could be lost or late.
  return {
    ...{ ...gate, dedupeKey: `${job.threadKey}:run.merge:scan-failed:${head}` },
    payload: { headSha: head, scanFailed: true },
  };
}

/**
 * Records that the scan job of this head failed for good, when `payload` is
 * that of {@link failedScanWake}. The scans without a result are then
 * unreadable, and are not asked for again until a trusted retry.
 *
 * Invariant: nothing is recorded for a head that is no longer the current
 * one, or while another scan job for it waits or runs.
 */
export async function recordFailedScan(
  deps: GateDeps,
  target: Pick<Scope, "repo" | "writes" | "modeChanged"> & { readonly pull: PullRequest },
  threadKey: string,
  payload: JsonObject,
): Promise<void> {
  const head = target.pull.headSha;
  if (payload["scanFailed"] !== true || payload["headSha"] !== head) return;
  const reading = await deps.facts.scans(target.pull);
  const missing = SCANS.filter((scan) => reading[scan].outcome === "pending");
  if (missing.length === 0) return;
  if ((await liveScan(deps, threadKey, head)) !== undefined) return;
  const detail = Object.fromEntries(missing.map((scan) => [scan, "unreadable"]));
  await recordFact(deps, target, failedKey(threadKey, head), detail);
}

/** The scan job of this head that waits or runs. */
async function liveScan(deps: GateDeps, threadKey: string, head: string): Promise<Job | undefined> {
  const states = ["queued", "claimed"] as const;
  const jobs = await deps.jobs.list({ threadKey, states, kinds: ["run.scan"] });
  return jobs.find((job) => job.payload["headSha"] === head);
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
 *   after a while, a limited number of times in a row per head; then that is recorded, and the
 *   gate, which is woken, posts the one notice. A job that fails, or is used
 *   up, wakes it the same way (`failedScanWake`).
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
    if (failed) {
      const tries = (await failedTries(deps, target, threadKey, head)) + 1;
      await recordFact(deps, target, tryKey(threadKey, head, tries), {});
      const delay = RETRY_AFTER_MS[tries - 1];
      if (delay !== undefined) {
        const again: NewJob = {
          ...scanJob(threadKey, head),
          availableAt: new Date(deps.clock.now().getTime() + delay),
        };
        return {
          ...{ kind: "done", reason: "scan-again", summary: "a scan did not complete" },
          followUps: outcomes.includes("blocked") ? [again, wake] : [again],
        };
      }
    } else {
      await deps.effects.clearHead(threadKey, SCAN_TRY_EFFECT, head);
      await deps.effects.clearHead(threadKey, SCAN_ENDED_EFFECT, head);
    }
    const endedAs = (outcome: ScanInput["outcome"]) => {
      const scans = SCANS.filter((scan) => reading[scan].outcome === outcome);
      return scans.length === 0 ? null : Object.fromEntries(scans.map((scan) => [scan, outcome]));
    };
    const unreadable = endedAs("unreadable");
    if (unreadable !== null) {
      await recordFact(deps, target, failedKey(threadKey, head), unreadable);
    }
    const notNeeded = endedAs("not-scanned");
    if (notNeeded !== null && reading.request !== undefined) {
      const key = notNeededKey(threadKey, head, reading.request);
      await recordFact(deps, target, key, notNeeded);
    }
    return failed
      ? { kind: "done", reason: "scan-failed", summary: "a scan failed", followUps: [wake] }
      : { kind: "done", reason: "scanned", summary: "the head was scanned", followUps: [wake] };
  };
}

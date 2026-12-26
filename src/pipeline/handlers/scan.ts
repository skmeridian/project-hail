import type { Job, JsonObject, NewJob } from "../../core/types.js";
import type { PullRequest } from "../../forge/types.js";
import type { ScanInput } from "../gate/index.js";

import type { Scope } from "./common.js";
import { recordFact, standingRow } from "./effect.js";
import type { GateDeps } from "./gateFacts.js";
import { stepJob } from "./stages.js";

/**
 * Effect kind of a scan that ended without a result for good, detail the
 * outcome per scan. One that failed has the key `<head>`: another base does
 * not have it tried again. One that is not needed has `<head>:<request>`.
 * Bound to the head, so a trusted retry (`clearHead`) scans again.
 */
export const SCAN_ENDED_EFFECT = "scan-ended";
/** Effect kind of one failed try of a head's scans: key `<head>:<n>`, bound to the head. */
export const SCAN_TRY_EFFECT = "scan-try";
/** When a scan that did not complete is tried again. After the last of these it has failed. */
export const RETRY_AFTER_MS = [5 * 60_000, 15 * 60_000] as const;

/** Every scan of a head. */
export const SCANS = ["secrets", "vulnerabilities", "scripts", "base-changes"] as const;

/** The outcomes of the scans of one head. */
export interface ScanReading {
  readonly secrets: ScanInput;
  readonly vulnerabilities: ScanInput;
  /**
   * Whether the change touches a script that the CI definitions of the base
   * branch call: `blocked` when it does, with the files as `found`. Those are
   * untrusted. Absent when no rule asks, which is no answer to one that does.
   */
  readonly scripts?: ScanInput;
  /**
   * Whether a merge of the base branch in the pull request left out a change
   * of the base: `blocked` when one did, or could not be judged for a reason
   * that will not change. A run that ran out of time is `unreadable` unless a
   * change was lost, and either way it is not stored. Absent when nobody asks.
   */
  readonly "base-changes"?: ScanInput;
  /**
   * Names what has to be scanned: the base, the settings and, for a result
   * that is too old, which one. Equal for the reader and the scan of the same
   * thing. Absent when that could not be told; nothing is then pending.
   */
  readonly request?: string;
}

/** What the gate knows about the scans, and the scan it has to ask for. */
export interface ScanFacts extends ScanReading {
  /** The job to queue: a result is missing, and no job for this head waits or runs to make it. */
  readonly ask: NewJob | null;
}

/**
 * The job that scans one head. Unlike a step's, its key names the head: the
 * later try of a scan that failed must not hold back the first scan of a
 * newer head, which would be merged into it.
 */
export function scanJob(threadKey: string, head: string): NewJob {
  const job = stepJob("run.scan", threadKey, head);
  return { ...job, dedupeKey: `${threadKey}:run.scan:${head}` };
}

/** The row of one failed try. `scanned` names what was scanned, when that is not the head. */
export const tryKey = (threadKey: string, head: string, n: number, scanned = head) => ({
  ...{ threadKey, kind: SCAN_TRY_EFFECT, key: `${scanned}:${String(n)}`, head },
});

/**
 * How many tries in a row failed at this head, over all its scan jobs: a job
 * asked for because the base moved goes on counting.
 */
export async function failedTries(
  deps: GateDeps,
  scope: Pick<Scope, "host" | "repo">,
  threadKey: string,
  head: string,
  scanned = head,
): Promise<number> {
  let tries = 0;
  while (
    tries <= RETRY_AFTER_MS.length &&
    (await standingRow(deps, scope, tryKey(threadKey, head, tries + 1, scanned))) !== null
  ) {
    tries += 1;
  }
  return tries;
}

export const failedKey = (threadKey: string, head: string) => ({
  ...{ threadKey, kind: SCAN_ENDED_EFFECT, key: head, head },
});
export const notNeededKey = (threadKey: string, head: string, request: string) => ({
  ...{ threadKey, kind: SCAN_ENDED_EFFECT, key: `${head}:${request}`, head },
});

/**
 * Reads the stored outcomes of the scans for the gate. Scans nothing.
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
  scope: Pick<Scope, "host" | "repo">,
  threadKey: string,
  pull: PullRequest,
): Promise<ScanFacts> {
  const head = pull.headSha;
  const reading = await deps.facts.scans(pull);
  const { request } = reading;
  const isPending = (scan: ScanInput | undefined): boolean => scan?.outcome === "pending";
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
  const scripts = reading.scripts && settled(reading.scripts, ended["scripts"]);
  const merges = reading["base-changes"] && settled(reading["base-changes"], ended["base-changes"]);
  const missing = [secrets, vulnerabilities, scripts, merges].some(isPending);
  const ask = missing && live === undefined ? scanJob(threadKey, head) : null;
  const optional = { ...(scripts && { scripts }), ...(merges && { "base-changes": merges }) };
  return { secrets, vulnerabilities, ...optional, request, ask };
}

/**
 * What a scan job that failed for good leaves behind instead of a notice: the
 * job that has the gate record it (`recordFailedScan`) and post the one
 * notice. Null for any other job, and for one that names no head.
 *
 * Invariant: a scan of a stored fix wakes the gate of that fix, never the one
 * of the pushed head.
 */
export function failedScanWake(job: Pick<Job, "kind" | "threadKey" | "payload">): NewJob | null {
  if (job.kind !== "run.scan") return null;
  const head = job.payload["headSha"];
  if (typeof head !== "string") return null;
  const gate = stepJob("run.merge", job.threadKey, head);
  const commit = job.payload["unpushedSha"];
  const unpushed = typeof commit === "string" ? { unpushedSha: commit } : {};
  // A key of its own: merged into a gate job that is queued already, the message could be lost or late.
  return {
    ...{
      ...gate,
      dedupeKey: `${job.threadKey}:run.merge:scan-failed:${unpushed.unpushedSha ?? head}`,
    },
    payload: { headSha: head, ...unpushed, scanFailed: true },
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
  target: Pick<Scope, "host" | "repo"> & { readonly pull: PullRequest },
  threadKey: string,
  payload: JsonObject,
): Promise<void> {
  const head = target.pull.headSha;
  if (payload["scanFailed"] !== true || payload["headSha"] !== head) return;
  const reading = await deps.facts.scans(target.pull);
  const missing = SCANS.filter((scan) => reading[scan]?.outcome === "pending");
  if (missing.length === 0) return;
  if ((await liveScan(deps, threadKey, head)) !== undefined) return;
  const detail = Object.fromEntries(missing.map((scan) => [scan, "unreadable"]));
  await recordFact(deps, target, failedKey(threadKey, head), detail);
}

/** The scan job of this head that waits or runs, or that of `commit`, a stored fix built on it. */
export async function liveScan(
  deps: GateDeps,
  threadKey: string,
  head: string,
  commit?: string,
): Promise<Job | undefined> {
  const states = ["queued", "claimed"] as const;
  const jobs = await deps.jobs.list({ threadKey, states, kinds: ["run.scan"] });
  return jobs.find(
    ({ payload }) => payload["headSha"] === head && payload["unpushedSha"] === commit,
  );
}

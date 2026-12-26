import type { Handler, NewJob } from "../../core/types.js";
import type { ScanInput } from "../gate/index.js";
import { ignore, isOutcome } from "./common.js";
import { recordFact } from "./effect.js";
import type { GateDeps } from "./gateFacts.js";
import {
  failedKey,
  failedTries,
  notNeededKey,
  RETRY_AFTER_MS,
  SCAN_ENDED_EFFECT,
  SCAN_TRY_EFFECT,
  scanJob,
  SCANS,
  tryKey,
} from "./scan.js";
import { scanUnpushed } from "./shadowVulns.js";
import { stepJob } from "./stages.js";
import { consentStop, openStage } from "./stageKit.js";
import type { StageOutcome } from "./stageKit.js";

/** Log event of a scan job that ended without scanning. */
const EVENT = "scan.skipped";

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
 * - A job that names a commit of shadow mode is done by `scanUnpushed`.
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
    if (payload["unpushedSha"] !== undefined) return scanUnpushed(deps, ctx, target);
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

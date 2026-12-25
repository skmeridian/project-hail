import { defaultFailureNotice, JOB_FAILED_NOTICE } from "../../core/jobEndings.js";
import type { FailureNoticeOf } from "../../core/jobEndings.js";
import type { OnExhausted } from "../../core/storeTypes.js";
import { failedScanWake } from "../../pipeline/handlers/scan.js";

/**
 * What is stored with a job that failed: its notice job, or for a scan the
 * gate job that posts the one notice of it.
 */
export const failureNotice: FailureNoticeOf = (claimed, outcome) =>
  failedScanWake(claimed.job) ?? defaultFailureNotice(claimed, outcome);

/**
 * What is stored when a claim stops a job for good: its notice job, or for a
 * scan the gate job that posts the one notice of it. A notice job itself gets
 * none, so notices cannot loop.
 */
export const exhaustedNotice: OnExhausted = (job, reason) => {
  const wake = failedScanWake(job);
  if (wake !== null) return [wake];
  return job.kind === "run.notice"
    ? []
    : [
        {
          kind: "run.notice",
          threadKey: job.threadKey,
          dedupeKey: `${job.threadKey}:run.notice:${JOB_FAILED_NOTICE}:${job.kind}:${reason}`,
          payload: {
            notice: JOB_FAILED_NOTICE,
            failedJobId: job.id,
            failedKind: job.kind,
            reason,
          },
        },
      ];
};

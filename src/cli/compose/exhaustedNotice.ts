import { defaultFailureNotice, jobFailedNotice } from "../../core/jobEndings.js";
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
 * What is stored when the store itself stops a job for good: the same job,
 * under the same key, as {@link failureNotice} gives for a failure the worker
 * recorded. A notice job itself gets none, so notices cannot loop.
 */
export const exhaustedNotice: OnExhausted = (job, reason) => {
  const next = failedScanWake(job) ?? jobFailedNotice(job, reason);
  return next === null ? [] : [next];
};

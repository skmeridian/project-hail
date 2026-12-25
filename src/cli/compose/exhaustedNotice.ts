import { jobFailedNotice } from "../../core/jobEndings.js";
import type { OnExhausted } from "../../core/storeTypes.js";

/**
 * The notice job stored when the store itself stops a job for good: the same
 * notice, under the same key, as for a failure the worker recorded. A notice
 * job itself gets none, so notices cannot loop.
 */
export const exhaustedNotice: OnExhausted = (job, reason) => {
  const notice = jobFailedNotice(job, reason);
  return notice === null ? [] : [notice];
};

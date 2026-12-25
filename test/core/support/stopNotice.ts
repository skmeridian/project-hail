import type { OnExhausted } from "../../../src/core/storeTypes.js";

/** The notice job a test store enqueues for a job that a claim stopped. */
export const stopNotice: OnExhausted = (job, reason) => [
  {
    kind: "run.notice",
    threadKey: job.threadKey,
    dedupeKey: `${job.threadKey}:run.notice:${job.id}`,
    payload: { stoppedJob: job.id, reason },
  },
];

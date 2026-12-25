import { JOB_FAILED_NOTICE } from "../../core/jobEndings.js";
import type { OnExhausted } from "../../core/storeTypes.js";

/** The notice job stored when a claim stops a job for good. A notice job itself gets none, so notices cannot loop. */
export const exhaustedNotice: OnExhausted = (job, reason) =>
  job.kind === "run.notice"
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

import { REASON_REQUEUE_LIMIT } from "../../core/jobRow.js";
import type { OnExhausted } from "../../core/storeTypes.js";
import type { Job, JobErrorHook, Logger } from "../../core/types.js";
import type { Metrics } from "../../observability/types.js";
import type { MetricName } from "../../observability/catalogue.js";

/** Where a lost notice is reported. */
export interface LostNoticeSinks {
  readonly log: Logger;
  readonly metrics: Pick<Metrics<MetricName>, "inc">;
}

/** The two places in which the worker learns that a job ended as failed. */
export interface LostNoticeWatch {
  /** For a job that a claim stops for good: reports, then answers as `next` does. */
  readonly onExhausted: (next: OnExhausted) => OnExhausted;
  /** For every other failure. */
  readonly onJobError: JobErrorHook;
}

/**
 * Tells the operator when a notice job failed. Such a job gets no notice of
 * its own (notices would loop), so the pull request stopped and nobody was
 * told there: a log event and a counter are the only ways left to learn it.
 *
 * Only stable codes and identifiers are logged, never error text. A stop at
 * a claim is reported before its transaction commits, so a rolled-back claim
 * can report the same job twice; it can never report it zero times.
 */
export function watchLostNotices({ log, metrics }: LostNoticeSinks): LostNoticeWatch {
  const report = (job: Job, reason: string): void => {
    if (job.kind !== "run.notice") return;
    const { notice, reason: stopped } = job.payload;
    log.event("notice.failed", {
      job_id: job.id,
      thread_key: job.threadKey,
      reason,
      ...(typeof notice === "string" ? { notice } : {}),
      ...(typeof stopped === "string" ? { stopped_because: stopped } : {}),
    });
    metrics.inc("hail_notices_failed_total", { reason });
  };
  return {
    onExhausted: (next) => (job, reason) => {
      // The worker hears of a job that was deferred too often through its error hook.
      const code: string = reason;
      if (code !== REASON_REQUEUE_LIMIT) report(job, code);
      return next(job, reason);
    },
    onJobError: ({ job }, outcome) => {
      report(job, outcome.reason ?? "failed");
      return Promise.resolve();
    },
  };
}

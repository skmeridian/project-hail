import { REASON_REQUEUE_LIMIT } from "../../core/jobRow.js";
import type { JobEndHook } from "../../core/jobRunner.js";
import type { OnExhausted } from "../../core/storeTypes.js";
import type { MetricName } from "../../observability/catalogue.js";
import type { Metrics } from "../../observability/types.js";

/** Counts the jobs of a worker, by kind and by how they ended. */
export interface JobCounters {
  /** For every run of a job. */
  readonly onJobEnd: JobEndHook;
  /** For a job that a claim stops for good, so that no run of it follows: counts, then answers as `next` does. */
  readonly onExhausted: (next: OnExhausted) => OnExhausted;
}

/**
 * Records `hail_jobs_total` and `hail_job_duration_seconds`.
 *
 * A stop at a claim is counted before its transaction commits, so a
 * rolled-back claim can count the same job twice; it is never missed. It has
 * no duration, because nothing ran.
 */
export function countJobs(metrics: Pick<Metrics<MetricName>, "inc" | "observe">): JobCounters {
  return {
    onJobEnd: ({ kind, result: outcome, durationMs }) => {
      metrics.inc("hail_jobs_total", { kind, outcome });
      metrics.observe("hail_job_duration_seconds", durationMs / 1000, { kind, outcome });
    },
    onExhausted: (next) => (job, reason) => {
      // A job that was deferred too often had a run, which reports it.
      if (reason !== REASON_REQUEUE_LIMIT) {
        metrics.inc("hail_jobs_total", { kind: job.kind, outcome: "failed" });
      }
      return next(job, reason);
    },
  };
}

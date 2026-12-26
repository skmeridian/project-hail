import assert from "node:assert/strict";
import { test } from "node:test";

import { countJobs } from "../../../src/cli/compose/jobMetrics.js";
import { METRIC_CATALOGUE } from "../../../src/observability/catalogue.js";
import { MetricRegistry } from "../../../src/observability/registry.js";
import { FakeClock } from "../../fakes/clock.js";
import { MemoryJobStore } from "../../fakes/memoryJobStore.js";

test("counts every run by kind and outcome, and a job that a claim stopped", async () => {
  const clock = new FakeClock();
  const registry = new MetricRegistry({ definitions: METRIC_CATALOGUE, now: () => clock.now() });
  const { onJobEnd, onExhausted } = countJobs(registry);
  onJobEnd({ kind: "comment", result: "done", durationMs: 2500 });
  onJobEnd({ kind: "comment", result: "retry", durationMs: 100 });

  const store = new MemoryJobStore(clock);
  await store.enqueue({
    ...{ kind: "run.fixer", threadKey: "octo-org/widgets#7", dedupeKey: "invented", payload: {} },
  });
  const claimed = await store.claim({ workerId: "w" });
  assert.ok(claimed);
  const { threadKey } = claimed.job;
  const notice = { kind: "run.notice" as const, threadKey, dedupeKey: "notice", payload: {} };
  assert.deepEqual(onExhausted(() => [notice])(claimed.job, "claims-abandoned"), [notice]);
  // The run of such a job reports it, so it is not counted here as well.
  onExhausted(() => [])(claimed.job, "requeue-limit");

  const series = (name: string) => {
    const family = registry.collect().families.find(({ definition }) => definition.name === name);
    return (family?.points ?? []).map((point) => [
      point.labels["kind"],
      point.labels["outcome"],
      "value" in point ? point.value : point.sum,
    ]);
  };
  assert.deepEqual(series("hail_jobs_total"), [
    ["comment", "done", 1],
    ["comment", "retry", 1],
    ["run.fixer", "failed", 1],
  ]);
  assert.deepEqual(
    series("hail_job_duration_seconds"),
    [
      ["comment", "done", 2.5],
      ["comment", "retry", 0.1],
    ],
    "a stop at a claim has no duration",
  );
});

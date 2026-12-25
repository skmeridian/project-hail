import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { watchLostNotices } from "../../../src/cli/compose/lostNotice.js";
import type { ClaimedJob, Job, Outcome } from "../../../src/core/types.js";
import { FakeClock } from "../../fakes/clock.js";
import { MemoryLogger } from "../../fakes/logger.js";
import { MemoryJobStore } from "../../fakes/memoryJobStore.js";

async function claimed(kind: Job["kind"]): Promise<ClaimedJob> {
  const store = new MemoryJobStore(new FakeClock());
  await store.enqueue({
    kind,
    threadKey: "octo-org/widgets#7",
    dedupeKey: "invented",
    payload: { notice: "job-failed", reason: "invented-stop", detail: "text from outside" },
  });
  const job = await store.claim({ workerId: "w" });
  assert.ok(job);
  return job;
}

function watch() {
  const log = new MemoryLogger();
  const lost = () => log.events.filter((entry) => entry.name === "notice.failed");
  const counted: unknown[] = [];
  const metrics = { inc: (name: string, labels?: unknown) => void counted.push([name, labels]) };
  return { lost, counted, ...watchLostNotices({ log, metrics }) };
}
const failed = (reason: string): Outcome => ({ kind: "failed", summary: "text", reason });

describe("watchLostNotices", () => {
  it("reports a failed notice job once, with codes only", async () => {
    const { lost, counted, onJobError, onExhausted } = watch();
    const notice = await claimed("run.notice");
    // Both places hear of a job that was deferred too often; only one may count it.
    onExhausted(() => [])(notice.job, "requeue-limit" as "claims-abandoned");
    await onJobError(notice, failed("requeue-limit"), undefined);
    const fields = {
      ...{ job_id: notice.job.id, thread_key: "octo-org/widgets#7", reason: "requeue-limit" },
      ...{ notice: "job-failed", stopped_because: "invented-stop" },
    };
    assert.deepEqual(
      lost().map((entry) => entry.fields),
      [fields],
    );
    assert.deepEqual(counted, [["hail_notices_failed_total", { reason: "requeue-limit" }]]);
  });

  it("reports a notice job that a claim stopped, and keeps the answer of the store's hook", async () => {
    const { lost, counted, onExhausted } = watch();
    const { job } = await claimed("run.notice");
    const next = [{ kind: "push" as const, threadKey: "x", dedupeKey: "x", payload: {} }];
    assert.equal(onExhausted(() => next)(job, "claims-abandoned"), next);
    assert.equal(lost().length, 1);
    assert.deepEqual(counted, [["hail_notices_failed_total", { reason: "claims-abandoned" }]]);
  });

  it("says nothing about any other job: that one has a notice", async () => {
    const { lost, counted, onJobError, onExhausted } = watch();
    const other = await claimed("run.internal-review");
    onExhausted(() => [])(other.job, "claims-abandoned");
    await onJobError(other, failed("handler-error"), undefined);
    assert.deepEqual([lost(), counted], [[], []]);
  });
});

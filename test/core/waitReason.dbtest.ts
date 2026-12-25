// What a job waits for is a column, written by the real job runner and queue,
// so a pause that ends finds the jobs it held up without reading error text.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import { createHandlerRegistry } from "../../src/core/handlers.js";
import { runJob } from "../../src/core/jobRunner.js";
import { unfenced } from "../../src/core/ownershipFence.js";
import { PgJobStore } from "../../src/core/queue.js";
import { RunnersPausedError, TransientError } from "../../src/core/types.js";
import { FakeClock } from "../fakes/clock.js";
import { MemoryLogger } from "../fakes/logger.js";
import { stopNotice } from "./support/stopNotice.js";
import { openTestDb } from "./support/testDb.js";
import type { TestDb } from "./support/testDb.js";

const DAY_MS = 86_400_000;

describe("job.wait_reason", () => {
  let scratch: TestDb;
  before(async () => {
    scratch = await openTestDb();
  });
  after(async () => {
    await scratch.close();
  });
  beforeEach(async () => {
    await scratch.db.query("TRUNCATE job, retry_budget");
  });

  const store = (maxRequeues = 100): PgJobStore =>
    new PgJobStore(scratch.db, {
      fence: unfenced("tests the queue alone"),
      onExhausted: stopNotice,
      maxRequeues,
    });
  /** Runs the one job with a handler that throws, `days` after it was created. */
  const run = async (jobs: PgJobStore, error: Error, days = 0): Promise<unknown> => {
    await scratch.db.query("UPDATE job SET available_at = now() WHERE state = 'queued'");
    const claimed = await jobs.claim({ workerId: "w1", includeKinds: ["run.internal-review"] });
    assert.ok(claimed);
    assert.equal((await row())?.wait_reason, null, "a running job waits for nothing");
    const registry = createHandlerRegistry();
    registry.register("run.internal-review", () => Promise.reject(error));
    const clock = new FakeClock(new Date(Date.now() + days * DAY_MS));
    await runJob({ store: jobs, registry, clock, log: new MemoryLogger() }, claimed);
    return row();
  };
  const row = async () =>
    (
      await scratch.db.query<{ state: string; wait_reason: string | null; reason: string | null }>(
        `SELECT state, wait_reason, outcome->>'reason' AS reason FROM job
         WHERE kind = 'run.internal-review'`,
      )
    ).rows[0];
  const enqueue = (jobs: PgJobStore) =>
    jobs.enqueue({
      ...{ kind: "run.internal-review", threadKey: "octo-org/widgets#1", dedupeKey: "k" },
      payload: {},
    });
  const paused = new RunnersPausedError("every runner is paused");

  it("names the pause while the job waits, retries and gives up", async () => {
    const jobs = store();
    await enqueue(jobs);
    const waiting = { state: "queued", wait_reason: "runners-paused", reason: null };
    assert.deepEqual(await run(jobs, paused), waiting);
    // Past the time a job may wait, each look spends an attempt; the last one ends it.
    let last = await run(jobs, paused, 3);
    assert.deepEqual(last, waiting);
    for (let n = 0; n < 5 && (await row())?.state === "queued"; n += 1) {
      last = await run(jobs, paused, 3);
    }
    assert.deepEqual(last, {
      ...{ state: "failed", wait_reason: "runners-paused", reason: "runners-paused-too-long" },
    });
  });

  it("names the pause when the queue itself stops the deferrals", async () => {
    const jobs = store(1);
    await enqueue(jobs);
    await run(jobs, paused);
    assert.deepEqual(await run(jobs, paused), {
      ...{ state: "failed", wait_reason: "runners-paused", reason: "requeue-limit" },
    });
  });

  it("is empty when the job is only tried again, also after a pause", async () => {
    const jobs = store();
    await enqueue(jobs);
    await run(jobs, paused);
    assert.deepEqual(await run(jobs, new TransientError("connection lost")), {
      ...{ state: "queued", wait_reason: null, reason: null },
    });
  });
});

// A step that is always told "not now": the real worker over the real queue
// and retry ledger, until the job stops.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import { createHandlerRegistry } from "../../src/core/handlers.js";
import { runJob } from "../../src/core/jobRunner.js";
import type { JobRunResult } from "../../src/core/jobRunner.js";
import { unfenced } from "../../src/core/ownershipFence.js";
import { PgJobStore } from "../../src/core/queue.js";
import { DEFAULT_RETRY_POLICY } from "../../src/core/retry.js";
import { PgRetryBudgetStore } from "../../src/core/retryBudgetStore.js";
import { RunnersPausedError } from "../../src/core/types.js";
import type { Handler } from "../../src/core/types.js";
import { FakeClock } from "../fakes/clock.js";
import { MemoryLogger } from "../fakes/logger.js";
import { stopNotice } from "./support/stopNotice.js";
import { openTestDb } from "./support/testDb.js";
import type { TestDb } from "./support/testDb.js";

const KIND = "run.internal-review";
const KEY = "octo-org/widgets#1";

let testDb: TestDb;

before(async () => {
  testDb = await openTestDb();
});
after(async () => {
  await testDb.close();
});
beforeEach(async () => {
  await testDb.db.query("TRUNCATE job, retry_budget RESTART IDENTITY");
});

/** Runs the paused step until no job of its kind is left, with one limit for the queue and the retry policy. */
async function runUntilStopped(
  maxDeferrals: number,
  head: string | null,
  handler: Handler = () => Promise.reject(new RunnersPausedError("invented pause")),
  shutdown?: AbortSignal,
): Promise<{ results: JobRunResult[]; log: MemoryLogger }> {
  const fence = unfenced("a test without an owner");
  const store = new PgJobStore(testDb.db, {
    fence,
    onExhausted: stopNotice,
    maxRequeues: maxDeferrals,
  });
  await store.enqueue({ kind: KIND, threadKey: KEY, dedupeKey: `${KEY}:review`, payload: {} });
  const registry = createHandlerRegistry();
  registry.register(KIND, handler);
  const log = new MemoryLogger();
  const results: JobRunResult[] = [];
  for (;;) {
    await testDb.db.query("UPDATE job SET available_at = now() WHERE state = 'queued'");
    const claimed = await store.claim({ workerId: "w", includeKinds: [KIND] });
    if (claimed === null) return { results, log };
    results.push(
      await runJob(
        {
          store,
          registry,
          clock: new FakeClock(new Date()),
          log,
          retryBudget: new PgRetryBudgetStore(testDb.db, { fence }),
          headReader: { headOf: () => Promise.resolve(head) },
          ...(shutdown === undefined ? {} : { shutdown }),
          retryPolicy: { ...DEFAULT_RETRY_POLICY, maxNotNowRequeues: maxDeferrals },
        },
        claimed,
      ),
    );
  }
}

async function rows(): Promise<unknown[]> {
  const found = await testDb.db.query(
    "SELECT kind, state, outcome->>'reason' AS reason, payload->>'reason' AS about FROM job ORDER BY id",
  );
  return found.rows;
}

describe("a job that is deferred again and again", () => {
  it("defers up to the limit, then stops with one notice and says so", async () => {
    // With no known head nothing counts per commit, so the queue's own bound is the one that ends it.
    const { results, log } = await runUntilStopped(3, null);
    assert.deepEqual(results, ["requeued", "requeued", "requeued", "failed"]);
    assert.equal(log.names().filter((name) => name === "job.requeued").length, 3);
    assert.equal(log.names().filter((name) => name === "job.failed").length, 1);
    assert.deepEqual(await rows(), [
      { kind: KIND, state: "failed", reason: "requeue-limit", about: null },
      { kind: "run.notice", state: "queued", reason: null, about: "requeue-limit" },
    ]);
  });

  it("ends a job that people interrupt again and again, without charging an attempt", async () => {
    const aborted = () => Promise.reject(new Error("aborted"));
    const { results } = await runUntilStopped(3, "a1b2c3d", aborted, AbortSignal.abort());
    assert.deepEqual(results, ["requeued", "requeued", "requeued", "failed"]);
    assert.deepEqual(await rows(), [
      { kind: KIND, state: "failed", reason: "requeue-limit", about: null },
      { kind: "run.notice", state: "queued", reason: null, about: "requeue-limit" },
    ]);
    const spent = await testDb.db.query("SELECT step FROM retry_budget WHERE used > 0");
    assert.deepEqual(spent.rows, []);
  });

  it("does not start again with a new job for the same step at the same commit", async () => {
    const first = await runUntilStopped(3, "a1b2c3d");
    assert.deepEqual(first.results, ["requeued", "requeued", "requeued", "retry", "failed"]);
    const second = await runUntilStopped(3, "a1b2c3d");
    assert.deepEqual(second.results, ["retry", "failed"], "nothing more is deferred for free");
    const moved = await runUntilStopped(3, "b2c3d4e");
    assert.deepEqual(moved.results.slice(0, 3), ["requeued", "requeued", "requeued"]);
  });

  it("counts again when a merge gives the waiting job another commit, and only then", async () => {
    const fence = unfenced("a test without an owner");
    const store = new PgJobStore(testDb.db, { fence, onExhausted: stopNotice, maxRequeues: 1 });
    const enqueue = (headSha: string) =>
      store.enqueue({
        ...{ kind: KIND, threadKey: KEY, dedupeKey: `${KEY}:review` },
        payload: { headSha },
      });
    const deferred = async () => {
      const claimed = await store.claim({ workerId: "w" });
      assert.ok(claimed);
      return store.requeueBounded(claimed.lease, { availableAt: new Date(0), reason: "paused" });
    };
    const due = () => testDb.db.query("UPDATE job SET available_at = now()");
    await enqueue("a1b2c3d");
    assert.equal(await deferred(), "requeued");
    await enqueue("b2c3d4e");
    await due();
    assert.equal(await deferred(), "requeued", "the new commit has a count of its own");
    await enqueue("b2c3d4e");
    await due();
    assert.equal(await deferred(), "exhausted");
  });

  it("is not stopped by the queue before the retry policy decides", async () => {
    // More than the bound the queue once had of its own.
    const { results } = await runUntilStopped(60, "a1b2c3d");
    assert.deepEqual(results.slice(0, 60), Array<JobRunResult>(60).fill("requeued"));
    assert.deepEqual(results.slice(60), ["retry", "failed"]);
    assert.deepEqual(await rows(), [
      { kind: KIND, state: "failed", reason: "runners-paused-too-long", about: null },
      { kind: "run.notice", state: "queued", reason: null, about: "runners-paused-too-long" },
    ]);
  });

  it("does not end a job that waits for a used-up budget, however often it looks", async () => {
    const limit = 200;
    let looks = 0;
    const { results } = await runUntilStopped(limit, "aaa111", () => {
      looks += 1;
      if (looks > limit + 5) return Promise.resolve({ kind: "done", summary: "went on" });
      const opens = new Date(Date.now() + 30 * 24 * 3_600_000);
      return Promise.reject(new RunnersPausedError("used up", opens, { untilReset: true }));
    });
    assert.equal(results.filter((result) => result === "requeued").length, limit + 5);
    assert.equal(results.at(-1), "done");
  });
});

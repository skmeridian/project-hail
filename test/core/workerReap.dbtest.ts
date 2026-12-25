// A worker dies while others keep running: one of them takes the job over,
// once, without a restart. Real leases in Postgres and the real clock.
import assert from "node:assert/strict";
import { after, before, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { createHandlerRegistry } from "../../src/core/handlers.js";
import { unfenced } from "../../src/core/ownershipFence.js";
import { PgJobStore } from "../../src/core/queue.js";
import { startWorker } from "../../src/core/worker.js";
import { MemoryLogger } from "../fakes/logger.js";
import { systemClock } from "../workspace/support/harness.js";
import { stopNotice } from "./support/stopNotice.js";
import { openTestDb } from "./support/testDb.js";
import type { TestDb } from "./support/testDb.js";

let scratch: TestDb;
before(async () => {
  scratch = await openTestDb();
});
after(() => scratch.close());

it(
  "several running workers take over a dead worker's jobs, each once",
  { timeout: 60_000 },
  async () => {
    const store = () =>
      new PgJobStore(scratch.db, { fence: unfenced("one test instance"), onExhausted: stopNotice });
    const queue = store();
    const JOBS = 5;
    for (let pr = 1; pr <= JOBS; pr += 1) {
      const threadKey = `octo-org/widgets#${String(pr)}`;
      await queue.enqueue({ kind: "comment", threadKey, dedupeKey: `${threadKey}:c`, payload: {} });
      assert.ok(await queue.claim({ workerId: "host-dead:1:g1", includeKinds: ["comment"] }));
    }
    const runs: string[] = [];
    const registry = createHandlerRegistry();
    registry.register("comment", ({ job }) => {
      runs.push(String(job.threadKey));
      return Promise.resolve({ kind: "done", summary: "ok" });
    });
    const workers = await Promise.all(
      ["host-a:1:g1", "host-b:1:g1", "host-c:1:g1"].map((workerId) =>
        startWorker(
          { store: store(), registry, clock: systemClock, log: new MemoryLogger() },
          { workerId, mode: "loop", capabilities: new Set(), pollMs: 100, staleSeconds: 3 },
        ),
      ),
    );
    try {
      assert.deepEqual(runs, [], "the leases still held when the workers started");
      while (runs.length < JOBS) await sleep(50);
      // Two more rounds of reaping: nothing comes back a second time.
      await sleep(2500);
    } finally {
      for (const worker of workers) worker.stop();
      await Promise.all(workers.map((worker) => worker.done));
    }
    assert.equal(new Set(runs).size, JOBS);
    assert.equal(runs.length, JOBS);
    const { byState } = await queue.stats();
    assert.deepEqual([byState.done, byState.claimed, byState.queued], [JOBS, 0, 0]);
  },
);

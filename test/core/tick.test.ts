import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { QUEUE_REAP_TASK_ID, reapStaleLeasesTask, runTick } from "../../src/core/tick.js";
import type { JobNeed, TickTask } from "../../src/core/types.js";
import { FakeClock } from "../fakes/clock.js";
import { MemoryLogger } from "../fakes/logger.js";
import { MemoryJobStore } from "../fakes/memoryJobStore.js";
import { newJob } from "./support.js";
import { inventedValue } from "../fakes/secrets.js";

/** Assembled at run time, so no literal in the repository has the shape of a credential. */
const INVENTED_PASSWORD = inventedValue("redaction", 14);
const CREDENTIAL_URL = `https://${["hail-bot", INVENTED_PASSWORD].join(":")}@example.com`;

function task(id: string, needs: TickTask["needs"], run: TickTask["run"]): TickTask {
  return { id, needs, run };
}

function options(capabilities: JobNeed[] = [], signal?: AbortSignal) {
  const log = new MemoryLogger();
  return {
    log,
    options: {
      capabilities: new Set(capabilities),
      clock: new FakeClock(),
      log,
      ...(signal === undefined ? {} : { signal }),
    },
  };
}

describe("runTick", () => {
  it("runs every task in order and reports summaries and counts", async () => {
    const ran: string[] = [];
    const { log, options: opts } = options();
    const report = await runTick(
      [
        task("queue.reap", [], () => {
          ran.push("queue.reap");
          return Promise.resolve({ summary: "reaped 2", counts: { requeued: 2 } });
        }),
        task("waits.sweep", [], () => {
          ran.push("waits.sweep");
          return Promise.resolve({ summary: "nothing due" });
        }),
      ],
      opts,
    );
    assert.deepEqual(ran, ["queue.reap", "waits.sweep"]);
    assert.equal(report.ok, true);
    assert.deepEqual(report.tasks[0], {
      id: "queue.reap",
      status: "done",
      summary: "reaped 2",
      counts: { requeued: 2 },
      durationMs: 0,
    });
    assert.deepEqual(log.names(), ["tick.done", "tick.done"]);
  });

  it("keeps going when a task fails, and reports the failure redacted", async () => {
    const { log, options: opts } = options();
    const report = await runTick(
      [
        task("gc.sweep", [], () => Promise.reject(new Error(`fetch ${CREDENTIAL_URL} failed`))),
        task("queue.reap", [], () => Promise.resolve({ summary: "ok" })),
      ],
      opts,
    );
    assert.equal(report.ok, false);
    assert.equal(report.tasks[0]?.status, "failed");
    assert.ok(!(report.tasks[0]?.error ?? "").includes(INVENTED_PASSWORD));
    assert.equal(report.tasks[1]?.status, "done");
    assert.deepEqual(log.names(), ["tick.failed", "tick.done"]);
  });

  it("skips a task whose needs this host cannot meet", async () => {
    let ran = false;
    const gc = task("gc.sweep", ["workspace"], () => {
      ran = true;
      return Promise.resolve({ summary: "swept" });
    });
    const short = await runTick([gc], options().options);
    assert.equal(ran, false);
    assert.deepEqual(short.tasks[0], {
      id: "gc.sweep",
      status: "skipped",
      reason: "missing-capability",
      durationMs: 0,
    });
    assert.equal(short.ok, true);
    await runTick([gc], options(["workspace"]).options);
    assert.equal(ran, true);
  });

  it("runs only the selected tasks and rejects unknown or duplicate ids", async () => {
    const ok = () => Promise.resolve({ summary: "ok" });
    const tasks = [task("queue.reap", [], ok), task("gc.sweep", [], ok)];
    const report = await runTick(tasks, { ...options().options, only: ["gc.sweep"] });
    assert.deepEqual(
      report.tasks.map((entry) => entry.status),
      ["skipped", "done"],
    );
    await assert.rejects(
      runTick(tasks, { ...options().options, only: ["nope"] }),
      /unknown tick task/u,
    );
    await assert.rejects(
      runTick([tasks[0] ?? task("x", [], ok), task("queue.reap", [], ok)], options().options),
      /duplicate tick task/u,
    );
  });

  it("stops before the next task once aborted", async () => {
    const controller = new AbortController();
    const report = await runTick(
      [
        task("queue.reap", [], () => {
          controller.abort();
          return Promise.resolve({ summary: "ok" });
        }),
        task("gc.sweep", [], () => Promise.resolve({ summary: "ok" })),
      ],
      options([], controller.signal).options,
    );
    assert.deepEqual(
      report.tasks.map((entry) => entry.reason ?? entry.status),
      ["done", "aborted"],
    );
  });
});

describe("reapStaleLeasesTask", () => {
  it("re-queues stale claimed jobs and is harmless when run twice", async () => {
    const clock = new FakeClock();
    const store = new MemoryJobStore(clock);
    await store.enqueue(newJob("comment", 1));
    await store.claim({ workerId: "host-a:1:g1" });
    clock.advance(300_000);
    const reap = reapStaleLeasesTask(store, 120);
    assert.equal(reap.id, QUEUE_REAP_TASK_ID);
    const ctx = { log: new MemoryLogger(), clock, signal: new AbortController().signal };
    assert.deepEqual((await reap.run(ctx)).counts, { requeued: 1, superseded: 0 });
    assert.deepEqual((await reap.run(ctx)).counts, { requeued: 0, superseded: 0 });
    assert.equal((await store.stats()).byState.queued, 1);
  });
});

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createHandlerRegistry } from "../../src/core/handlers.js";
import { selfEventPreflight } from "../../src/core/selfEvents.js";
import { TransientError } from "../../src/core/types.js";
import type { Handler, JobNeed, JsonValue } from "../../src/core/types.js";
import {
  makeWorkerId,
  readWorkerCaps,
  RUNTIME_KEY_MAX_JOBS,
  RUNTIME_KEY_MAX_LONG_JOBS,
  startWorker,
  workerIdPrefix,
} from "../../src/core/worker.js";
import type { WorkerDeps, WorkerOptions } from "../../src/core/worker.js";
import { FakeClock } from "../fakes/clock.js";
import { MemoryLogger } from "../fakes/logger.js";
import { MemoryJobStore } from "../fakes/memoryJobStore.js";
import { deferred, flush, newJob } from "./support.js";

const ID = makeWorkerId("host-a", 100, "g2");
const SHORT = new Set<JobNeed>();
const done: Handler = () => Promise.resolve({ kind: "done", summary: "ok" });

function rig() {
  const clock = new FakeClock();
  const store = new MemoryJobStore(clock);
  const log = new MemoryLogger();
  const registry = createHandlerRegistry();
  const start = (options: Partial<WorkerOptions> = {}, deps: Partial<WorkerDeps> = {}) =>
    startWorker(
      { store, registry, clock, log, ...deps },
      { workerId: ID, mode: "drain", capabilities: SHORT, pollMs: 1000, ...options },
    );
  return { clock, store, log, registry, start };
}

describe("startWorker", () => {
  it("drain mode runs a thread's jobs one after another and exits when the queue is empty", async () => {
    const r = rig();
    const order: string[] = [];
    r.registry.register("comment", (ctx) => {
      order.push(ctx.job.dedupeKey);
      return Promise.resolve({ kind: "done", summary: "ok" });
    });
    await r.store.enqueue(newJob("comment", 1, {}, ":a"));
    await r.store.enqueue(newJob("comment", 1, {}, ":b"));
    await r.store.enqueue(newJob("comment", 2, {}, ":a"));
    const worker = await r.start();
    const summary = await worker.done;
    assert.deepEqual(summary, { workerId: ID, end: "drained", claimed: 3 });
    assert.equal(order.length, 3);
    assert.equal((await r.store.stats()).byState.done, 3);
    assert.equal(r.clock.pendingTimers, 0);
  });

  it("once mode claims exactly one job", async () => {
    const r = rig();
    r.registry.register("comment", done);
    await r.store.enqueue(newJob("comment", 1));
    await r.store.enqueue(newJob("comment", 2));
    const summary = await (await r.start({ mode: "once" })).done;
    assert.equal(summary.end, "once");
    const stats = await r.store.stats();
    assert.equal(stats.byState.done, 1);
    assert.equal(stats.byState.queued, 1);
  });

  it("claims only kinds it has a handler for and the capabilities to run", async () => {
    const r = rig();
    r.registry.register("comment", done);
    r.registry.register("run.fixer", done);
    await r.store.enqueue(newJob("run.fixer", 1));
    await r.store.enqueue(newJob("review", 2));
    await r.store.enqueue(newJob("comment", 3));
    const summary = await (await r.start()).done;
    assert.equal(summary.claimed, 1);
    const left = await r.store.list({ states: ["queued"] });
    assert.deepEqual(left.map((job) => job.kind).sort(), ["review", "run.fixer"]);
  });

  it("refuses to start when it could claim nothing", async () => {
    const r = rig();
    r.registry.register("run.fixer", done);
    await assert.rejects(r.start(), /can claim nothing/u);
  });

  it("refuses to start on a store that does not store follow-ups with the ending", async () => {
    const r = rig();
    r.registry.register("comment", done);
    // A contract-v1 store: it accepts the extra arguments and silently drops them.
    const v1 = Object.assign(Object.create(r.store) as MemoryJobStore, {
      transactionalFollowUps: undefined,
    });
    await r.store.enqueue(newJob("comment", 1));
    await assert.rejects(r.start({}, { store: v1 }), /transactionalFollowUps/u);
    assert.equal((await r.store.stats()).byState.queued, 1, "nothing was claimed");
    assert.deepEqual(r.log.names(), [], "it failed before doing anything");
  });

  it("reaps stale leases and this host's dead holders before the first claim", async () => {
    const r = rig();
    r.registry.register("comment", done);
    await r.store.enqueue(newJob("comment", 1));
    await r.store.enqueue(newJob("comment", 2));
    await r.store.enqueue(newJob("comment", 3));
    await r.store.claim({ workerId: "host-b:7:g1" }); // stale, other host
    r.clock.advance(200_000);
    await r.store.claim({ workerId: "host-a:99:g1" }); // fresh, dead process on this host
    await r.store.claim({ workerId: "host-b:8:g1" }); // fresh, other host: must be left alone
    const worker = await r.start(
      {},
      {
        liveWorkerIds: () => Promise.resolve([]),
        hostWorkerIds: () => Promise.resolve(["host-a:99:g1", "host-a:100:g1"]),
      },
    );
    const summary = await worker.done;
    assert.equal(summary.claimed, 2);
    const stats = await r.store.stats();
    assert.equal(stats.byState.done, 2);
    assert.equal(stats.byState.claimed, 1);
  });

  it("still runs when the start-up reap fails", async () => {
    const r = rig();
    r.registry.register("comment", done);
    await r.store.enqueue(newJob("comment", 1));
    const store = Object.assign(Object.create(r.store) as MemoryJobStore, {
      reap: () => Promise.reject(new Error("db down")),
    });
    const summary = await (await r.start({}, { store })).done;
    assert.equal(summary.claimed, 1);
    assert.ok(r.log.names().includes("worker.reap.error"));
  });

  /** Another host's worker claims the only job and is never heard of again. */
  const abandoned = async (r: ReturnType<typeof rig>) => {
    r.registry.register("comment", done);
    await r.store.enqueue(newJob("comment", 1));
    assert.ok(await r.store.claim({ workerId: "host-b:7:g1" }));
  };
  const pass = async (r: ReturnType<typeof rig>, seconds: number): Promise<void> => {
    for (let i = 0; i < seconds; i += 1) {
      r.clock.advance(1000);
      await flush(4);
    }
  };

  it("takes over the job of a holder that dies while this worker keeps running", async () => {
    const r = rig();
    await abandoned(r);
    const worker = await r.start({ mode: "loop", staleSeconds: 300 });
    await pass(r, 299);
    assert.equal((await r.store.stats()).byState.claimed, 1, "the lease has not run out");
    await pass(r, 62);
    assert.equal((await r.store.stats()).byState.done, 1);
    const reaps = r.log.events.filter((event) => event.name === "worker.reap");
    assert.deepEqual(
      reaps.map((event) => event.fields["source"]),
      ["stale", "periodic"],
      "a reap that found nothing is not logged each time",
    );
    worker.stop();
    await worker.done;
    assert.equal(r.clock.pendingTimers, 0);
  });

  it("logs each job that was ended because its kind is gone", async () => {
    const r = rig();
    r.registry.register("comment", done);
    const reap = r.store.reap.bind(r.store);
    const retired = [{ jobId: "7", kind: "run.cleanup-workspace" }];
    r.store.reap = async (seconds) => ({ ...(await reap(seconds)), retired: retired.splice(0) });
    await (
      await r.start({ mode: "drain" })
    ).done;
    const logged = r.log.events.filter((event) => event.name === "job.retired");
    assert.deepEqual(
      logged.map(({ fields }) => [fields["job_id"], fields["kind"]]),
      [["7", "run.cleanup-workspace"]],
    );
  });

  /** A wait that ran out and, when taken, queues its follow-up. */
  const overdue = (r: ReturnType<typeof rig>) => {
    let due = 1;
    return async (): Promise<number> => {
      const taken = due;
      due = 0;
      if (taken > 0) await r.store.enqueue(newJob("comment", 1));
      return taken;
    };
  };

  for (const mode of ["once", "drain", "loop"] as const) {
    it(`takes up a wait that ran out while no worker was there, in ${mode} mode`, async () => {
      const r = rig();
      r.registry.register("comment", done);
      const worker = await r.start({ mode }, { takeExpiredWaits: overdue(r) });
      if (mode === "loop") {
        await pass(r, 2);
        worker.stop();
      }
      assert.equal((await worker.done).claimed, 1);
      const events = r.log.events.filter((event) => event.name === "worker.waits-expired");
      assert.deepEqual(
        events.map((event) => event.fields["count"]),
        [1],
      );
    });
  }

  it("takes up waits again while it runs, before a drain ends, and after a failed look", async () => {
    const r = rig();
    r.registry.register("comment", done);
    const take = overdue(r);
    let looks = 0;
    const takeExpiredWaits = () => {
      looks += 1;
      return looks === 1 ? Promise.reject(new Error("db down")) : take();
    };
    const drained = await r.start({}, { takeExpiredWaits });
    assert.equal((await drained.done).claimed, 1, "the look before the end");
    assert.ok(r.log.names().includes("worker.waits-expired.error"));

    const later = rig();
    later.registry.register("comment", done);
    let due = false;
    const once = overdue(later);
    const worker = await later.start(
      { mode: "loop" },
      { takeExpiredWaits: () => (due ? once() : Promise.resolve(0)) },
    );
    await pass(later, 5);
    due = true;
    await pass(later, 62);
    worker.stop();
    assert.equal((await worker.done).claimed, 1, "the periodic look");
  });

  it("reaps more often than once a minute when the lease is short", async () => {
    const r = rig();
    await abandoned(r);
    const worker = await r.start({ mode: "loop", staleSeconds: 40 });
    await pass(r, 52);
    assert.equal((await r.store.stats()).byState.done, 1);
    worker.stop();
    await worker.done;
  });

  it("goes on reaping after a failed reap, and while its own lanes are full", async () => {
    const r = rig();
    await abandoned(r);
    const gate = deferred<void>();
    r.registry.register("review", async () => {
      await gate.promise;
      return { kind: "done", summary: "ok" };
    });
    await r.store.enqueue(newJob("review", 2));
    let failures = 2;
    const store = Object.assign(Object.create(r.store) as MemoryJobStore, {
      reap: (seconds: number) => {
        failures -= 1;
        return failures >= 0 ? Promise.reject(new Error("db down")) : r.store.reap(seconds);
      },
    });
    const caps = { total: 1, long: 1 };
    const worker = await r.start({ mode: "loop", staleSeconds: 300, caps }, { store });
    await pass(r, 362);
    const states = async () => (await r.store.stats()).byState;
    assert.equal((await states()).queued, 1, "free for any other worker");
    gate.resolve();
    await pass(r, 2);
    assert.equal((await states()).done, 2);
    worker.stop();
    await worker.done;
  });

  it("drain and once look for abandoned jobs again before they end", async () => {
    for (const mode of ["drain", "once"] as const) {
      const r = rig();
      await abandoned(r);
      // The lease runs out between the start-up reap and the empty queue.
      const claim = r.store.claim.bind(r.store);
      let first = true;
      const store = Object.assign(Object.create(r.store) as MemoryJobStore, {
        claim: (options: Parameters<typeof claim>[0]) => {
          if (first) r.clock.advance(301_000);
          first = false;
          return claim(options);
        },
      });
      const summary = await (await r.start({ mode, staleSeconds: 300 }, { store })).done;
      assert.equal(summary.claimed, 1, mode);
      assert.equal((await r.store.stats()).byState.done, 1, mode);
    }
  });

  it("once frees an abandoned job after its own, for the next run on any host", async () => {
    const r = rig();
    await abandoned(r);
    r.registry.register("review", () => {
      r.clock.advance(301_000);
      return Promise.resolve({ kind: "done", summary: "ok" });
    });
    await r.store.enqueue(newJob("review", 2));
    const summary = await (await r.start({ mode: "once", staleSeconds: 300 })).done;
    assert.equal(summary.claimed, 1);
    const { byState } = await r.store.stats();
    assert.deepEqual([byState.done, byState.queued, byState.claimed], [1, 1, 0]);
  });

  it("retries a transient failure after the backoff in loop mode", async () => {
    const r = rig();
    let calls = 0;
    r.registry.register("comment", () => {
      calls += 1;
      return calls === 1
        ? Promise.reject(new TransientError("db busy"))
        : Promise.resolve({ kind: "done", summary: "ok" });
    });
    await r.store.enqueue(newJob("comment", 1));
    const worker = await r.start({ mode: "loop" });
    await flush();
    assert.equal(calls, 1);
    for (let i = 0; i < 46; i += 1) {
      r.clock.advance(1000);
      await flush(2);
    }
    assert.equal(calls, 2);
    worker.stop();
    assert.equal((await worker.done).end, "stopped");
    assert.equal((await r.store.stats()).byState.done, 1);
  });

  it("stop lets an in-flight job finish; the grace period then aborts it and refunds the attempt", async () => {
    const r = rig();
    const gate = deferred<void>();
    r.registry.register(
      "comment",
      (ctx) =>
        new Promise((resolve, reject) => {
          ctx.signal.addEventListener("abort", () => {
            reject(new Error("aborted"));
          });
          void gate.promise.then(() => {
            resolve({ kind: "done", summary: "ok" });
          });
        }),
    );
    await r.store.enqueue(newJob("comment", 1));
    const worker = await r.start({ mode: "loop", shutdownGraceMs: 30_000 });
    await flush();
    worker.stop();
    let settled = false;
    void worker.done.then(() => (settled = true));
    r.clock.advance(29_000);
    await flush();
    assert.equal(settled, false, "the worker waits for the job inside the grace period");
    r.clock.advance(1000);
    await flush();
    assert.equal((await worker.done).end, "stopped");
    const [job] = await r.store.list();
    assert.equal(job?.state, "queued");
    assert.equal(job?.attempts, 0);
    assert.equal(r.clock.pendingTimers, 0);
  });

  it("requestDrain retires the worker without aborting its job", async () => {
    const r = rig();
    const gate = deferred<void>();
    let aborted = false;
    r.registry.register("comment", async (ctx) => {
      ctx.signal.addEventListener("abort", () => (aborted = true));
      await gate.promise;
      return { kind: "done", summary: "ok" };
    });
    await r.store.enqueue(newJob("comment", 1));
    await r.store.enqueue(newJob("comment", 2));
    const worker = await r.start({ mode: "loop", caps: { total: 1, long: 1 } });
    await flush();
    worker.requestDrain();
    gate.resolve();
    assert.deepEqual(await worker.done, { workerId: ID, end: "drain-requested", claimed: 1 });
    assert.equal(aborted, false);
    assert.equal((await r.store.stats()).byState.queued, 1);
  });

  it("ends an event caused by the bot's own write without running its handler", async () => {
    const r = rig();
    let handled = 0;
    r.registry.register("comment", () => {
      handled += 1;
      return Promise.resolve({ kind: "done", summary: "ok" });
    });
    await r.store.enqueue(newJob("comment", 1, { author: "hail-bot[bot]", authorId: "4100" }));
    await r.store.enqueue(newJob("comment", 2, { author: "alice", authorId: "101" }));
    const self = { accountIds: ["4100"] };
    const worker = await r.start({}, { preflight: selfEventPreflight(() => self) });
    await worker.done;
    assert.equal(handled, 1);
    const jobs = await r.store.list({ threadKey: "octo-org/widgets#1" });
    assert.equal(jobs[0]?.outcome?.reason, "self-event");
  });
});

describe("readWorkerCaps", () => {
  const config = (values: Record<string, JsonValue>) => ({
    get: (key: string) => Promise.resolve(values[key] ?? null),
  });

  it("uses runtime values when they are non-negative integers, else the defaults", async () => {
    const defaults = { total: 4, long: 2 };
    assert.deepEqual(await readWorkerCaps(config({}), defaults), defaults);
    assert.deepEqual(
      await readWorkerCaps(
        config({ [RUNTIME_KEY_MAX_JOBS]: 0, [RUNTIME_KEY_MAX_LONG_JOBS]: 1 }),
        defaults,
      ),
      { total: 0, long: 1 },
    );
    assert.deepEqual(
      await readWorkerCaps(
        config({ [RUNTIME_KEY_MAX_JOBS]: "8", [RUNTIME_KEY_MAX_LONG_JOBS]: -1 }),
        defaults,
      ),
      defaults,
    );
  });

  it("applies a cap changed at run time to a running worker", async () => {
    const r = rig();
    const gates = [deferred<void>(), deferred<void>()];
    let started = 0;
    r.registry.register("comment", async () => {
      const gate = gates[started];
      started += 1;
      await gate?.promise;
      return { kind: "done", summary: "ok" };
    });
    await r.store.enqueue(newJob("comment", 1));
    await r.store.enqueue(newJob("comment", 2));
    const values: Record<string, JsonValue> = { [RUNTIME_KEY_MAX_JOBS]: 1 };
    const worker = await r.start({ mode: "loop" }, { runtimeConfig: config(values) });
    await flush();
    assert.equal(started, 1);
    values[RUNTIME_KEY_MAX_JOBS] = 2;
    r.clock.advance(1000);
    await flush();
    assert.equal(started, 2);
    worker.stop();
    for (const gate of gates) gate.resolve();
    await worker.done;
  });
});

describe("worker ids", () => {
  it("are unique per process start and share the host prefix", () => {
    assert.equal(makeWorkerId("host-a", 100, "g2"), "host-a:100:g2");
    assert.ok(makeWorkerId("host-a", 100, "g3").startsWith(workerIdPrefix("host-a")));
    assert.notEqual(makeWorkerId("host-a", 100, "g2"), makeWorkerId("host-a", 100, "g3"));
  });
});

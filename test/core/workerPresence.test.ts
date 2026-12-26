// A worker process signs in, renews its sign of life while it runs, and signs out.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createHandlerRegistry } from "../../src/core/handlers.js";
import type { WorkerMode } from "../../src/core/types.js";
import { startWorker } from "../../src/core/worker.js";
import type { WorkerDeps } from "../../src/core/worker.js";
import { FakeClock } from "../fakes/clock.js";
import { MemoryLogger } from "../fakes/logger.js";
import { MemoryJobStore } from "../fakes/memoryJobStore.js";
import { deferred, flush, newJob } from "./support.js";

function rig(mode: WorkerMode, failing = false) {
  const clock = new FakeClock();
  const store = new MemoryJobStore(clock);
  const log = new MemoryLogger();
  const registry = createHandlerRegistry();
  const said: string[] = [];
  const say = (what: string) => (): Promise<void> => {
    said.push(what);
    return failing ? Promise.reject(new Error("no answer")) : Promise.resolve();
  };
  const presence: NonNullable<WorkerDeps["presence"]> = {
    announce: say("here"),
    leave: say("gone"),
  };
  const start = () =>
    startWorker(
      { store, registry, clock, log, presence },
      { workerId: "host-a:1:g1", mode, capabilities: new Set(), pollMs: 1000, staleSeconds: 900 },
    );
  return { clock, store, log, registry, said, start };
}

describe("the presence of a worker", () => {
  it("is renewed every minute while the worker is idle, and signed out at a clean stop", async () => {
    const r = rig("loop");
    r.registry.register("comment", () => Promise.resolve({ kind: "done", summary: "ok" }));
    const worker = await r.start();
    assert.deepEqual(r.said, ["here"]);
    for (const minute of [1, 2]) {
      r.clock.advance(60_000);
      await flush();
      assert.equal(r.said.length, 1 + minute, `after minute ${String(minute)}`);
    }
    worker.stop();
    r.clock.advance(1000);
    await worker.done;
    assert.deepEqual(r.said, ["here", "here", "here", "gone"]);
    assert.equal(r.clock.pendingTimers, 0);
  });

  it("is renewed while a job runs, in a run that ends after one job as well", async () => {
    const r = rig("once");
    const job = deferred<undefined>();
    r.registry.register("comment", async () => {
      await job.promise;
      return { kind: "done", summary: "ok" };
    });
    await r.store.enqueue(newJob("comment", 1));
    const worker = await r.start();
    await flush();
    r.clock.advance(60_000);
    await flush();
    assert.deepEqual(r.said, ["here", "here"]);
    job.resolve(undefined);
    await worker.done;
    assert.equal(r.said.at(-1), "gone");
  });

  it("never stops the worker when it cannot be written", async () => {
    const r = rig("drain", true);
    r.registry.register("comment", () => Promise.resolve({ kind: "done", summary: "ok" }));
    await r.store.enqueue(newJob("comment", 1));
    const summary = await (await r.start()).done;
    assert.deepEqual([summary.end, summary.claimed], ["drained", 1]);
    assert.deepEqual(r.said, ["here", "gone"]);
    assert.equal(r.log.events.filter(({ name }) => name === "worker.presence.error").length, 2);
  });
});

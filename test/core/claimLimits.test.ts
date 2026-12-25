import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  RUNTIME_KEY_CLAIM_LIMITS,
  parseClaimLimits,
  shareClaimLimits,
} from "../../src/core/claimLimits.js";
import { createHandlerRegistry } from "../../src/core/handlers.js";
import type { ClaimLimits } from "../../src/core/types.js";
import { startWorker } from "../../src/core/worker.js";
import { FakeClock } from "../fakes/clock.js";
import { MemoryLogger } from "../fakes/logger.js";
import { MemoryJobStore } from "../fakes/memoryJobStore.js";
import { MemoryRuntimeConfigStore } from "../fakes/memoryRuntimeConfigStore.js";
import { newJob } from "./support.js";

const limits = (agentTotal: number): ClaimLimits => ({
  agentTotal,
  defaultRepo: { agent: 1, sync: 1 },
  perRepo: { "octo-org/widgets": { agent: 4, sync: 1 } },
});

describe("claim limits shared by every worker", () => {
  it("applies the limits of the worker started last to all, and says that it replaced others", async () => {
    const store = new MemoryRuntimeConfigStore(new FakeClock());
    const log = new MemoryLogger();
    const first = await shareClaimLimits({ configured: limits(8), store }, "host-a:1:a", log);
    assert.deepEqual(await first(), limits(8));
    assert.deepEqual(log.names(), []);
    const second = await shareClaimLimits({ configured: limits(2), store }, "host-b:1:a", log);
    assert.deepEqual(await first(), limits(2));
    assert.deepEqual(await second(), limits(2));
    assert.deepEqual(log.names(), ["worker.limits.replaced.warn"]);
    // The same limits again change nothing and are not reported.
    await shareClaimLimits({ configured: limits(2), store }, "host-c:1:a", log);
    assert.equal(log.names().length, 1);
    assert.equal((await store.audit(RUNTIME_KEY_CLAIM_LIMITS)).length, 2);
  });

  it("keeps the limits of repositories that only another instance lists", async () => {
    const store = new MemoryRuntimeConfigStore(new FakeClock());
    const log = new MemoryLogger();
    const of = (repo: string, agent: number): ClaimLimits => ({
      agentTotal: 8,
      defaultRepo: { agent: 1, sync: 1 },
      perRepo: { [repo]: { agent, sync: 1 } },
    });
    const read = await shareClaimLimits({ configured: of("octo-org/a", 3), store }, "a:1:a", log);
    await shareClaimLimits({ configured: of("octo-org/b", 5), store }, "b:1:a", log);
    assert.deepEqual((await read()).perRepo, {
      "octo-org/a": { agent: 3, sync: 1 },
      "octo-org/b": { agent: 5, sync: 1 },
    });
    assert.deepEqual(log.names(), [], "adding a repository replaces nothing");
    // Its own entries still count when another write lost them.
    await store.set(
      RUNTIME_KEY_CLAIM_LIMITS,
      { agentTotal: 8, defaultRepo: { agent: 1, sync: 1 }, perRepo: {} },
      "test",
    );
    assert.deepEqual((await read()).perRepo["octo-org/a"], { agent: 3, sync: 1 });
  });

  it("keeps the last limits it read when a read fails or the value is malformed", async () => {
    const inner = new MemoryRuntimeConfigStore(new FakeClock());
    let down = false;
    const store = {
      get: (key: string) => (down ? Promise.reject(new Error("down")) : inner.get(key)),
      set: inner.set.bind(inner),
    };
    const log = new MemoryLogger();
    const read = await shareClaimLimits({ configured: limits(8), store }, "host-a:1:a", log);
    await inner.set(
      RUNTIME_KEY_CLAIM_LIMITS,
      { agentTotal: 3, defaultRepo: { agent: 1, sync: 1 }, perRepo: {} },
      "test",
    );
    assert.equal((await read()).agentTotal, 3);
    down = true;
    assert.equal((await read()).agentTotal, 3);
    assert.deepEqual(log.names(), ["worker.limits.error"]);
    down = false;
    await inner.set(RUNTIME_KEY_CLAIM_LIMITS, { agentTotal: "many" }, "test");
    assert.equal((await read()).agentTotal, 3);
  });

  it("accepts only a complete value", () => {
    assert.deepEqual(
      parseClaimLimits({ agentTotal: 8, defaultRepo: { agent: 1, sync: 1 }, perRepo: {} })
        ?.agentTotal,
      8,
    );
    for (const value of [null, 3, [], { agentTotal: 8 }])
      assert.equal(parseClaimLimits(value), null);
    assert.equal(
      parseClaimLimits({
        agentTotal: 8,
        defaultRepo: { agent: 1, sync: 1 },
        perRepo: { "octo-org/widgets": { agent: -1, sync: 1 } },
      }),
      null,
    );
  });

  it("makes a worker claim under the stored limits, not under its own", async () => {
    const clock = new FakeClock();
    const jobs = new MemoryJobStore(clock);
    const log = new MemoryLogger();
    const registry = createHandlerRegistry();
    registry.register("run.internal-review", () =>
      Promise.resolve({ kind: "done", summary: "ok" }),
    );
    const store = new MemoryRuntimeConfigStore(new FakeClock());
    const closed = {
      get: store.get.bind(store),
      set: () => Promise.reject(new Error("read-only")),
    };
    await store.set(
      RUNTIME_KEY_CLAIM_LIMITS,
      { agentTotal: 0, defaultRepo: { agent: 1, sync: 1 }, perRepo: {} },
      "test",
    );
    await jobs.enqueue(newJob("run.internal-review", 1));
    const worker = await startWorker(
      { store: jobs, registry, clock, log, claimLimits: { configured: limits(8), store: closed } },
      { workerId: "host-a:1:a", mode: "drain", capabilities: new Set(["workspace", "agent"]) },
    );
    assert.equal((await worker.done).claimed, 0);
  });
});

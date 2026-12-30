import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createHandlerRegistry } from "../../src/core/handlers.js";
import type { ClaimLimits, JobKind, JobNeed, NewJob } from "../../src/core/types.js";
import { startWorker } from "../../src/core/worker.js";
import type { WorkerDeps } from "../../src/core/worker.js";
import { FakeClock } from "../fakes/clock.js";
import { MemoryLogger } from "../fakes/logger.js";
import type { LoggedEvent } from "../fakes/logger.js";
import { MemoryJobStore } from "../fakes/memoryJobStore.js";
import { MemoryRuntimeConfigStore } from "../fakes/memoryRuntimeConfigStore.js";
import { flush } from "./support.js";

const REVIEW: JobKind = "run.internal-review";
const HOUR = 3_600_000;

function review(repo: string, pr: number): NewJob {
  const threadKey = `${repo}#${String(pr)}`;
  return { kind: REVIEW, threadKey, dedupeKey: `${threadKey}:${REVIEW}`, payload: {} };
}

function limits(heavyTotal: number, heavy: number): ClaimLimits {
  return { heavyTotal, defaultRepo: { heavy, sync: 1 }, perRepo: {} };
}

/** A worker in loop mode beside another one that already runs `running`. */
async function rig(configured: ClaimLimits, running: NewJob[], deps: Partial<WorkerDeps> = {}) {
  const clock = new FakeClock();
  const store = new MemoryJobStore(clock);
  const log = new MemoryLogger();
  const registry = createHandlerRegistry();
  const never = new Promise<never>(() => undefined);
  registry.register(REVIEW, () => never);
  registry.register("comment", () => Promise.resolve({ kind: "done", summary: "ok" }));
  for (const job of running) {
    await store.enqueue(job);
    assert.ok((await store.claim({ workerId: "host-b:1:a" })) !== null);
  }
  const claimLimits = { configured, store: new MemoryRuntimeConfigStore(clock) };
  const start = async (mode: "loop" | "once" | "drain" = "loop") => {
    const worker = await startWorker(
      { store, registry, clock, log, claimLimits, ...deps },
      {
        ...{ workerId: "host-a:1:a", mode, pollMs: 10_000, staleSeconds: 1_000_000_000 },
        capabilities: new Set<JobNeed>(["workspace", "agent"]),
      },
    );
    await flush();
    return worker;
  };
  const pass = async (ms: number, step = 10_000): Promise<void> => {
    for (let left = ms; left > 0; left -= step) {
      clock.advance(step);
      await flush();
    }
  };
  const lines = (): LoggedEvent[] =>
    log.events.filter((event) => event.name === "worker.claim.waiting");
  return { clock, store, log, start, pass, lines };
}

describe("worker.claim.waiting", () => {
  it("names the repository that is at its limit", async () => {
    const r = await rig(limits(8, 1), [review("octo-org/widgets", 1)]);
    await r.store.enqueue(review("octo-org/widgets", 2));
    await r.store.enqueue(review("octo-org/widgets", 3));
    await r.start();
    const [line, ...more] = r.lines();
    assert.equal(more.length, 0);
    assert.deepEqual(line?.fields, {
      ...{ worker_id: "host-a:1:a", due: 2, reasons: ["repository_limit"] },
      ...{ overall_limit: 0, repository_limit: 2, not_owned: 0, agents_paused: 0 },
      ...{ memory: 0, worker_paused: 0, excluded: 0 },
      ...{ unexplained: 0, worker_limit: 0, site_changed: 0, pull_request_busy: 0 },
      ...{ repositories: ["octo-org/widgets"], waited_seconds: 0 },
    });
  });

  it("names the overall limit, and not the repository that is below its own", async () => {
    const r = await rig(limits(1, 4), [review("octo-org/widgets", 1)]);
    await r.store.enqueue(review("octo-org/tools", 1));
    await r.start();
    const fields = r.lines()[0]?.fields;
    assert.deepEqual(fields?.["reasons"], ["overall_limit"]);
    assert.equal(fields["overall_limit"], 1);
    assert.deepEqual(fields["repositories"], []);
  });

  it("writes nothing for an empty queue, a job of later or a busy pull request", async () => {
    const running = review("octo-org/widgets", 1);
    const r = await rig(limits(1, 1), [running]);
    await r.store.enqueueAt(
      review("octo-org/tools", 1),
      new Date(r.clock.now().getTime() + 10 * HOUR),
    );
    await r.store.enqueue({ ...running, kind: "comment", dedupeKey: "again" });
    await r.start();
    await r.pass(HOUR);
    assert.deepEqual(r.lines(), []);
  });

  it("names memory, excluded kinds and a paused worker", async () => {
    const two = [review("octo-org/widgets", 1), review("octo-org/widgets", 2)];
    const reasonsWith = async (deps: Partial<WorkerDeps>): Promise<unknown> => {
      const r = await rig(limits(8, 4), [], deps);
      for (const job of two) await r.store.enqueue(job);
      await r.start();
      return r.lines()[0]?.fields["reasons"];
    };
    const caps = async (key: string, value: number): Promise<Partial<WorkerDeps>> => {
      const runtimeConfig = new MemoryRuntimeConfigStore(new FakeClock());
      await runtimeConfig.set(key, value, "test");
      return { runtimeConfig };
    };
    assert.deepEqual(
      await reasonsWith({
        ...(await caps("worker.max_long_jobs", 2)),
        holdLongClaims: () => ({ hold: true, reason: "low-memory" }),
      }),
      ["memory"],
    );
    assert.deepEqual(await reasonsWith({ excludeKinds: () => [REVIEW] }), ["excluded"]);
    assert.deepEqual(await reasonsWith(await caps("worker.max_jobs", 0)), ["worker_paused"]);
    assert.deepEqual(await reasonsWith(await caps("worker.max_long_jobs", 0)), ["worker_paused"]);
    assert.equal(
      await reasonsWith(await caps("worker.max_long_jobs", 1)),
      undefined,
      "a worker whose own places are taken is no news",
    );
  });

  it("names a repository of another instance, and never claims its job", async () => {
    const r = await rig(limits(8, 4), [], {
      excludeRepos: () => Promise.resolve(["octo-org/tools"]),
    });
    await r.store.enqueue(review("octo-org/tools", 1));
    await r.start();
    const fields = r.lines()[0]?.fields;
    assert.deepEqual(fields?.["reasons"], ["not_owned"]);
    assert.deepEqual([fields["not_owned"], fields["repositories"]], [1, ["octo-org/tools"]]);
    assert.equal((await r.store.list())[0]?.attempts, 0);
  });

  it("names jobs that wait because their agents are paused", async () => {
    const r = await rig(limits(8, 4), []);
    await r.store.enqueue(review("octo-org/tools", 1));
    const claimed = await r.store.claim({ workerId: "host-b:1:a" });
    assert.ok(claimed !== null);
    const availableAt = new Date(r.clock.now().getTime() + 10 * HOUR);
    await r.store.requeueWithoutAttempt(claimed.lease, { availableAt, reason: "runners-paused" });
    await r.start();
    const fields = r.lines()[0]?.fields;
    assert.deepEqual(fields?.["reasons"], ["agents_paused"]);
    assert.deepEqual([fields["due"], fields["agents_paused"]], [0, 1]);
  });

  it("claims as before when it cannot read which repositories to leave", async () => {
    const r = await rig(limits(8, 4), [], {
      excludeRepos: () => Promise.reject(new Error("down")),
    });
    await r.store.enqueue({ ...review("octo-org/tools", 1), kind: "comment" });
    await r.start();
    assert.ok(r.log.names().includes("worker.claim.repos.error"));
    assert.equal((await r.store.stats()).byState.done, 1);
  });

  it("repeats at growing intervals, and tells a new reason at once", async () => {
    let excluded: JobKind[] = [];
    const r = await rig(limits(8, 1), [review("octo-org/widgets", 1)], {
      excludeKinds: () => excluded,
    });
    await r.store.enqueue(review("octo-org/widgets", 2));
    let reads = 0;
    const dueJobs = r.store.dueJobs.bind(r.store);
    r.store.dueJobs = (kinds) => {
      reads += 1;
      return dueJobs(kinds);
    };
    await r.start();
    await r.pass(HOUR);
    const waited = r.lines().map((line) => line.fields["waited_seconds"]);
    assert.deepEqual(waited, [0, 60, 180, 420, 900, 1860]);
    assert.ok(reads <= 61, `one read a minute, not one a poll: ${String(reads)}`);

    excluded = [REVIEW];
    await r.pass(60_000);
    assert.deepEqual(r.lines().at(-1)?.fields["reasons"], ["repository_limit", "excluded"]);
    const told = r.lines().length;
    await r.pass(48 * HOUR, HOUR / 4);
    const later = r.lines().slice(told);
    assert.ok(later.length >= 8 && later.length <= 12, `every 6 hours: ${String(later.length)}`);

    await r.store.supersedeQueued("octo-org/widgets#2", "test");
    await r.pass(HOUR);
    const before = r.lines().length;
    await r.store.enqueue(review("octo-org/widgets", 3));
    await r.pass(60_000);
    assert.equal(r.lines().length, before + 1, "after an hour without one it is news again");
  });

  it("says it before a worker that ends with an empty claim", async () => {
    for (const mode of ["once", "drain"] as const) {
      const r = await rig(limits(1, 1), [review("octo-org/widgets", 1)]);
      await r.store.enqueue(review("octo-org/tools", 1));
      assert.equal((await (await r.start(mode)).done).claimed, 0);
      assert.equal(r.lines().length, 1, mode);
    }
  });

  it("goes on claiming when the reasons cannot be read", async () => {
    const r = await rig(limits(1, 1), []);
    r.store.dueJobs = () => Promise.reject(new Error("down"));
    await r.start();
    assert.ok(r.log.names().includes("worker.claim.waiting.error"));
    await r.store.enqueue({ ...review("octo-org/tools", 1), kind: "comment" });
    await r.pass(10_000);
    assert.equal((await r.store.stats()).byState.done, 1);
  });
});

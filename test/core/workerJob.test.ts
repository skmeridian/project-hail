import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createHandlerRegistry } from "../../src/core/handlers.js";
import { splitOutcome } from "../../src/core/followUps.js";
import { runJob } from "../../src/core/jobRunner.js";
import type { JobRunnerDeps } from "../../src/core/jobRunner.js";
import {
  LeaseLostError,
  RateLimitedError,
  RunnersPausedError,
  SupersededError,
  TransientError,
} from "../../src/core/types.js";
import type { ClaimedJob, Handler, JobKind, JsonObject } from "../../src/core/types.js";
import { FakeClock } from "../fakes/clock.js";
import { MemoryLogger } from "../fakes/logger.js";
import { MemoryJobStore } from "../fakes/memoryJobStore.js";
import { MemoryRetryBudget } from "../fakes/memoryRetryBudget.js";
import { deferred, flush, newJob } from "./support.js";

const WORKER = "host-a:1:g1";

interface Rig {
  readonly clock: FakeClock;
  readonly store: MemoryJobStore;
  readonly log: MemoryLogger;
  readonly hookCalls: string[];
  deps(extra?: Partial<JobRunnerDeps>): JobRunnerDeps;
  claim(kind?: JobKind, payload?: JsonObject): Promise<ClaimedJob>;
}

function rig(handler: Handler, kind: JobKind = "comment"): Rig {
  const clock = new FakeClock();
  const store = new MemoryJobStore(clock);
  const log = new MemoryLogger();
  const registry = createHandlerRegistry();
  registry.register(kind, handler);
  const hookCalls: string[] = [];
  return {
    clock,
    store,
    log,
    hookCalls,
    deps: (extra = {}) => ({
      store,
      registry,
      clock,
      log,
      onJobError: (claimed, outcome) => {
        hookCalls.push(`${claimed.job.id}:${outcome.reason ?? ""}`);
        return Promise.resolve();
      },
      ...extra,
    }),
    async claim(claimKind = kind, payload = {}) {
      await store.enqueue(newJob(claimKind, 1, payload));
      const claimed = await store.claim({ workerId: WORKER });
      assert.ok(claimed !== null);
      return claimed;
    },
  };
}

async function row(r: Rig, id: string) {
  const job = await r.store.get(id);
  assert.ok(job !== null);
  return job;
}

describe("runJob outcome mapping", () => {
  it("records a done outcome and logs job.done", async () => {
    const r = rig(() => Promise.resolve({ kind: "done", summary: "reviewed" }));
    const claimed = await r.claim();
    assert.equal(await runJob(r.deps(), claimed), "done");
    const job = await row(r, claimed.job.id);
    assert.equal(job.state, "done");
    assert.deepEqual(job.outcome, { kind: "done", summary: "reviewed" });
    assert.deepEqual(r.log.names(), ["job.start", "job.done"]);
    assert.deepEqual(r.hookCalls, []);
  });

  it("records an ignored outcome without calling the failure hook", async () => {
    const r = rig(() => Promise.resolve({ kind: "ignored", summary: "x", reason: "no-consent" }));
    const claimed = await r.claim();
    assert.equal(await runJob(r.deps(), claimed), "ignored");
    assert.equal((await row(r, claimed.job.id)).outcome?.reason, "no-consent");
    assert.deepEqual(r.hookCalls, []);
  });

  it("fails a returned failed outcome without retry and calls the hook exactly once", async () => {
    const r = rig(() => Promise.resolve({ kind: "failed", summary: "nope", reason: "gate" }));
    const claimed = await r.claim();
    assert.equal(await runJob(r.deps(), claimed), "failed");
    const job = await row(r, claimed.job.id);
    assert.equal(job.state, "failed");
    assert.equal(job.outcome?.reason, "gate");
    assert.deepEqual(r.hookCalls, [`${claimed.job.id}:gate`]);
  });

  it("treats a return value that is not an outcome as a failure, never as success", async () => {
    const r = rig((() => Promise.resolve({ ok: true })) as unknown as Handler);
    const claimed = await r.claim();
    assert.equal(await runJob(r.deps(), claimed), "failed");
    assert.equal((await row(r, claimed.job.id)).outcome?.reason, "handler-error");
  });

  it("fails an unclassified throw, redacts the stored error and calls the hook", async () => {
    const r = rig(() =>
      Promise.reject(new Error("push to https://hail-bot:hunter2secret@example.com/x failed")),
    );
    const claimed = await r.claim();
    assert.equal(await runJob(r.deps(), claimed), "failed");
    const job = await row(r, claimed.job.id);
    assert.equal(job.state, "failed");
    assert.ok(job.error !== null && !job.error.includes("hunter2secret"));
    assert.equal(r.hookCalls.length, 1);
  });

  it("retries a transient error with backoff and keeps the attempt", async () => {
    const r = rig(() => Promise.reject(new TransientError("db busy")));
    const claimed = await r.claim();
    assert.equal(await runJob(r.deps(), claimed), "retry");
    const job = await row(r, claimed.job.id);
    assert.equal(job.state, "queued");
    assert.equal(job.attempts, 1);
    assert.equal(job.availableAt.getTime(), r.clock.now().getTime() + 45_000);
    assert.deepEqual(r.hookCalls, []);
  });

  it("re-queues a rate-limited job past the reset and refunds the attempt", async () => {
    const clockStart = new Date("2026-01-01T00:00:00.000Z").getTime();
    const resetAt = new Date(clockStart + 120_000);
    const r = rig(() => Promise.reject(new RateLimitedError("slow down", resetAt)));
    const claimed = await r.claim();
    assert.equal(await runJob(r.deps(), claimed), "requeued");
    const job = await row(r, claimed.job.id);
    assert.equal(job.state, "queued");
    assert.equal(job.attempts, 0);
    assert.equal(job.availableAt.getTime(), resetAt.getTime());
    assert.deepEqual(r.hookCalls, []);
  });

  it("re-queues a paused job for 30 minutes without a notice", async () => {
    const r = rig(() => Promise.reject(new RunnersPausedError("all runners paused")));
    const claimed = await r.claim();
    assert.equal(await runJob(r.deps(), claimed), "requeued");
    const job = await row(r, claimed.job.id);
    assert.equal(job.availableAt.getTime(), r.clock.now().getTime() + 30 * 60_000);
    assert.equal(job.attempts, 0);
    assert.deepEqual(r.hookCalls, []);
  });

  it("ends a superseded job quietly", async () => {
    const r = rig(() => Promise.reject(new SupersededError()));
    const claimed = await r.claim();
    assert.equal(await runJob(r.deps(), claimed), "superseded");
    const job = await row(r, claimed.job.id);
    assert.equal(job.outcome?.kind, "superseded");
    assert.deepEqual(r.hookCalls, []);
    assert.ok(r.log.names().includes("job.superseded"));
  });

  it("fails a job whose kind has no handler", async () => {
    const r = rig(() => Promise.resolve({ kind: "done", summary: "x" }), "review");
    const claimed = await r.claim("comment");
    assert.equal(await runJob(r.deps(), claimed), "failed");
    assert.equal((await row(r, claimed.job.id)).outcome?.reason, "no-handler");
  });
});

describe("runJob leases and heartbeats", () => {
  it("heartbeats every 15 s while the handler runs and passes activity on", async () => {
    const gate = deferred<void>();
    const r = rig(async (ctx) => {
      ctx.activity();
      await gate.promise;
      return { kind: "done", summary: "x" };
    });
    const claimed = await r.claim();
    const running = runJob(r.deps(), claimed);
    await flush();
    r.clock.advance(14_999);
    await flush();
    assert.equal((await row(r, claimed.job.id)).lastActivityAt, null);
    r.clock.advance(1);
    await flush();
    const first = await row(r, claimed.job.id);
    assert.equal(first.heartbeatAt?.getTime(), r.clock.now().getTime());
    assert.ok(first.lastActivityAt !== null);
    r.clock.advance(15_000);
    await flush();
    assert.equal((await row(r, claimed.job.id)).heartbeatAt?.getTime(), r.clock.now().getTime());
    gate.resolve();
    assert.equal(await running, "done");
    assert.equal(r.clock.pendingTimers, 0);
  });

  it("aborts the handler and writes nothing once the lease is lost", async () => {
    let aborted: unknown;
    const r = rig(
      (ctx) =>
        new Promise((resolve) => {
          ctx.signal.addEventListener("abort", () => {
            aborted = ctx.signal.reason;
            resolve({ kind: "done", summary: "finished anyway" });
          });
        }),
    );
    const claimed = await r.claim();
    const running = runJob(r.deps(), claimed);
    await flush();
    // The job is reaped and claimed again by another worker.
    r.clock.advance(10_000);
    await r.store.reap(5);
    const second = await r.store.claim({ workerId: "host-b:2:g1" });
    assert.ok(second !== null);
    r.clock.advance(5000);
    await flush();
    assert.equal(await running, "lease-lost");
    assert.ok(aborted instanceof LeaseLostError);
    const job = await row(r, claimed.job.id);
    assert.equal(job.state, "claimed");
    assert.equal(job.claimedBy, "host-b:2:g1");
    assert.equal(job.outcome, null);
    assert.deepEqual(r.hookCalls, []);
  });

  it("makes ctx.heartbeat throw LeaseLostError when the lease is gone", async () => {
    const r = rig(async (ctx) => {
      await r.store.supersede(ctx.job.id, "newer head");
      await ctx.heartbeat();
      return { kind: "done", summary: "unreachable" };
    });
    const claimed = await r.claim();
    assert.equal(await runJob(r.deps(), claimed), "lease-lost");
    assert.equal((await row(r, claimed.job.id)).outcome?.kind, "superseded");
  });

  it("does not call the failure hook when the failed write lost the lease", async () => {
    const r = rig(async (ctx) => {
      await r.store.supersede(ctx.job.id, "newer head");
      throw new Error("boom");
    });
    const claimed = await r.claim();
    assert.equal(await runJob(r.deps(), claimed), "lease-lost");
    assert.deepEqual(r.hookCalls, []);
  });

  it("survives a store that throws on the final write, and a hook that throws", async () => {
    const r = rig(() => Promise.reject(new Error("boom")));
    const claimed = await r.claim();
    const broken = Object.assign(Object.create(r.store) as MemoryJobStore, {
      fail: () => Promise.reject(new Error("connection lost")),
    });
    assert.equal(await runJob(r.deps({ store: broken }), claimed), "write-error");
    assert.deepEqual(r.hookCalls, []);
    assert.ok(r.log.names().includes("job.write.error"));

    const again = rig(() => Promise.reject(new Error("boom")));
    const claimedAgain = await again.claim();
    const result = await runJob(
      again.deps({ onJobError: () => Promise.reject(new Error("notice failed")) }),
      claimedAgain,
    );
    assert.equal(result, "failed");
    assert.ok(again.log.names().includes("job.error-hook.failed"));
  });

  it("re-queues an interrupted job with its attempt refunded on shutdown", async () => {
    const shutdown = new AbortController();
    const r = rig(
      (ctx) =>
        new Promise((_resolve, reject) => {
          ctx.signal.addEventListener("abort", () => {
            reject(new Error("aborted"));
          });
        }),
    );
    const claimed = await r.claim();
    const running = runJob(r.deps({ shutdown: shutdown.signal }), claimed);
    await flush();
    shutdown.abort();
    assert.equal(await running, "requeued");
    const job = await row(r, claimed.job.id);
    assert.equal(job.state, "queued");
    assert.equal(job.attempts, 0);
    assert.deepEqual(r.hookCalls, []);
  });
});

describe("runJob retry budget per (thread, head, step)", () => {
  const failing: Handler = () => Promise.reject(new TransientError("db busy"));

  async function spendOn(r: Rig, budget: MemoryRetryBudget, head: string) {
    const claimed = await r.claim("comment", { headSha: head });
    const result = await runJob(r.deps({ retryBudget: budget }), claimed);
    // Make the next enqueue a new row, as a fresh event for the same head would.
    if (result === "retry") await r.store.supersedeQueued(claimed.job.threadKey, "test");
    return result;
  }

  it("does not give a new job row at the same head a fresh budget, and resets on a new head", async () => {
    const r = rig(failing);
    const budget = new MemoryRetryBudget();
    const results: string[] = [];
    for (let i = 0; i < 6; i += 1) results.push(await spendOn(r, budget, "aaa111"));
    assert.deepEqual(results, ["retry", "retry", "retry", "retry", "retry", "failed"]);
    assert.equal(r.hookCalls.length, 1);
    assert.equal(await spendOn(r, budget, "bbb222"), "retry");
  });

  it("bounds refunded re-queues by count", async () => {
    const r = rig(() => Promise.reject(new RunnersPausedError("paused")));
    const budget = new MemoryRetryBudget();
    const policy = {
      maxAttempts: 6,
      backoffStepSeconds: 45,
      backoffCapSeconds: 300,
      pausedDelaySeconds: 60,
      minNotNowDelaySeconds: 5,
      maxNotNowDelaySeconds: 3600,
      notNowBudgetSeconds: 86_400,
      maxNotNowRequeues: 2,
    };
    const claimed = await r.claim();
    const deps = r.deps({ retryBudget: budget, retryPolicy: policy });
    assert.equal(await runJob(deps, claimed), "requeued");
    const results: string[] = [];
    for (let i = 0; i < 2; i += 1) {
      r.clock.advance(61_000);
      const next = await r.store.claim({ workerId: WORKER });
      assert.ok(next !== null);
      results.push(await runJob(deps, next));
    }
    assert.deepEqual(results, ["requeued", "retry"]);
    assert.equal((await row(r, claimed.job.id)).attempts, 1);
  });

  it("falls back to the lease's attempt count when the ledger is unreadable", async () => {
    const r = rig(failing);
    const claimed = await r.claim();
    const broken = { spend: () => Promise.reject(new Error("ledger down")) };
    assert.equal(await runJob(r.deps({ retryBudget: broken }), claimed), "retry");
    assert.ok(r.log.names().includes("job.retry-budget.error"));
  });
});

describe("runJob follow-ups and preflight", () => {
  const followUp = newJob("run.merge", 1);

  it("finishes and enqueues follow-ups in one store call, and stores no follow-ups in the outcome", async () => {
    const r = rig(() =>
      Promise.resolve({ kind: "done", summary: "passed", followUps: [followUp] }),
    );
    const claimed = await r.claim();
    assert.equal(await runJob(r.deps(), claimed), "done");
    assert.deepEqual((await row(r, claimed.job.id)).outcome, { kind: "done", summary: "passed" });
    const queued = await r.store.list({ states: ["queued"] });
    assert.deepEqual(
      queued.map((job) => job.kind),
      ["run.merge"],
    );
  });

  it("enqueues nothing when the lease was lost before the ending", async () => {
    const r = rig(async (ctx) => {
      await r.store.supersede(ctx.job.id, "newer head");
      return { kind: "done", summary: "passed", followUps: [followUp] };
    });
    const claimed = await r.claim();
    assert.equal(await runJob(r.deps(), claimed), "lease-lost");
    assert.deepEqual(await r.store.list({ states: ["queued"] }), []);
  });

  it("without an outbox, enqueues before finishing and only while the lease holds", async () => {
    const r = rig(() =>
      Promise.resolve({ kind: "done", summary: "passed", followUps: [followUp] }),
    );
    const order: string[] = [];
    const plain = {
      heartbeat: r.store.heartbeat.bind(r.store),
      fail: r.store.fail.bind(r.store),
      requeueWithoutAttempt: r.store.requeueWithoutAttempt.bind(r.store),
      enqueue: (job: Parameters<MemoryJobStore["enqueue"]>[0]) => {
        order.push("enqueue");
        return r.store.enqueue(job);
      },
      finish: (...args: Parameters<MemoryJobStore["finish"]>) => {
        order.push("finish");
        return r.store.finish(...args);
      },
    };
    const claimed = await r.claim();
    assert.equal(await runJob(r.deps({ store: plain }), claimed), "done");
    assert.deepEqual(order, ["enqueue", "finish"]);
  });

  it("rejects malformed follow-ups as a handler error", () => {
    assert.equal(splitOutcome({ kind: "done", summary: "x", followUps: [{ kind: "nope" }] }), null);
    assert.equal(splitOutcome({ kind: "done", summary: "x", followUps: "run.merge" }), null);
  });

  it("ends the job from the preflight without calling the handler", async () => {
    let called = false;
    const r = rig(() => {
      called = true;
      return Promise.resolve({ kind: "done", summary: "x" });
    });
    const claimed = await r.claim();
    const preflight = () => ({
      kind: "ignored" as const,
      summary: "own write",
      reason: "self-event",
    });
    assert.equal(await runJob(r.deps({ preflight }), claimed), "ignored");
    assert.equal(called, false);
    assert.equal((await row(r, claimed.job.id)).outcome?.reason, "self-event");
  });
});

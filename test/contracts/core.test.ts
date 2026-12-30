import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  JOB_KINDS,
  JOB_NEEDS,
  LONG_KINDS,
  claimLane,
  canRun,
  classifyError,
  isJobKind,
} from "../../src/core/types.js";
import {
  kindsRunnableWith,
  LeaseLostError,
  RateLimitedError,
  RunnersPausedError,
} from "../../src/core/types.js";
import { SupersededError, TransientError } from "../../src/core/types.js";
import type {
  AgentRunStore,
  BreakerStore,
  EffectStore,
  Handler,
  HandlerRegistry,
} from "../../src/core/types.js";
import type {
  Job,
  JobNeed,
  JobStore,
  Lease,
  NewJob,
  Outcome,
  ResourceTracker,
} from "../../src/core/types.js";
import type {
  RuntimeConfigStore,
  ThreadStore,
  TickTask,
  VerdictStore,
  WaitStore,
} from "../../src/core/types.js";
import { FakeClock } from "../fakes/clock.js";
import { MemoryLogger } from "../fakes/logger.js";

const never = (): never => {
  throw new Error("not called in a compile-time contract test");
};

describe("core contracts", () => {
  it("lists the stable job kinds and derives the long lane from needs", () => {
    assert.equal(JOB_KINDS.length, 25);
    assert.equal(new Set(JOB_KINDS).size, JOB_KINDS.length);
    assert.deepEqual([...LONG_KINDS].sort(), [
      "run.build-look",
      "run.external-agent",
      "run.fixer",
      "run.internal-review",
      "run.resolve-conflict",
    ]);
    const heavy = JOB_KINDS.filter((kind) => claimLane(kind) === "heavy" && !LONG_KINDS.has(kind));
    assert.deepEqual(heavy, ["run.measure", "run.scan"]);
    assert.ok(isJobKind("run.merge"));
    assert.ok(!isJobKind("run.unknown"));
    for (const kind of JOB_KINDS) assert.ok(Array.isArray(JOB_NEEDS[kind]), kind);
  });

  it("lets a short worker claim only kinds that need nothing", () => {
    const short = new Set<JobNeed>();
    const agent = new Set<JobNeed>(["workspace", "agent"]);
    assert.ok(canRun("run.merge", short));
    assert.ok(!canRun("run.fixer", short));
    // Its checkout comes with the agent step, though it starts no agent.
    assert.ok(!canRun("run.update-branch", new Set<JobNeed>(["workspace"])));
    assert.equal(claimLane("run.update-branch"), "sync");
    assert.ok(canRun("run.fixer", agent));
    assert.ok(!kindsRunnableWith(short).some((kind) => LONG_KINDS.has(kind)));
    assert.deepEqual(kindsRunnableWith(agent), [...JOB_KINDS]);
  });

  it("classifies errors by type and treats unknown errors as fatal", () => {
    const reset = new Date("2026-01-01T00:10:00.000Z");
    assert.deepEqual(classifyError(new TransientError("x")), { retryClass: "transient" });
    assert.deepEqual(classifyError(new RateLimitedError("x", reset)), {
      retryClass: "rate-limited",
      retryAt: reset,
    });
    assert.deepEqual(classifyError(new RunnersPausedError("x", reset)), {
      retryClass: "paused",
      retryAt: reset,
    });
    assert.deepEqual(classifyError(new RunnersPausedError("x")), { retryClass: "paused" });
    assert.deepEqual(classifyError(new SupersededError()), { retryClass: "superseded" });
    assert.deepEqual(classifyError(new LeaseLostError()), { retryClass: "lease-lost" });
    assert.deepEqual(classifyError(new Error("ECONNRESET timeout 503")), { retryClass: "fatal" });
    assert.deepEqual(classifyError({ retryClass: "made-up" }), { retryClass: "fatal" });
    assert.deepEqual(classifyError("transient"), { retryClass: "fatal" });
    assert.deepEqual(classifyError({ retryClass: "transient" }), { retryClass: "transient" });
  });

  it("can be satisfied by minimal objects", async () => {
    const lease: Lease = { jobId: "1", workerId: "host-a:1:1", attempt: 1 };
    const newJob: NewJob = {
      kind: "run.merge",
      dedupeKey: "octo-org/widgets#7:run.merge",
      threadKey: "octo-org/widgets#7",
      payload: { pr: 7 },
    };
    const job: Job = {
      ...newJob,
      id: "1",
      state: "claimed",
      attempts: 1,
      availableAt: new Date(0),
      claimedBy: lease.workerId,
      claimedAt: new Date(0),
      heartbeatAt: new Date(0),
      lastActivityAt: null,
      finishedAt: null,
      error: null,
      outcome: null,
      deliveryId: null,
      createdAt: new Date(0),
    };
    const outcome: Outcome = { kind: "ignored", summary: "no consent", reason: "no-consent" };

    const jobs: JobStore = {
      ingest: (delivery) =>
        Promise.resolve({ duplicate: false, deliveryId: delivery.deliveryId, jobs: [] }),
      enqueue: () => Promise.resolve({ jobId: "1", created: true }),
      enqueueIfIdle: () => Promise.resolve(true),
      enqueueAt: () => Promise.resolve({ jobId: "1", created: true }),
      claim: () => Promise.resolve({ job, lease }),
      heartbeat: () => Promise.resolve(true),
      finish: () => Promise.resolve(true),
      fail: () => Promise.resolve(true),
      requeueWithoutAttempt: () => Promise.resolve("requeued"),
      supersede: () => Promise.resolve(false),
      supersedeQueued: () => Promise.resolve(0),
      reap: () => Promise.resolve({ requeued: [], superseded: [] }),
      reapDeadHolders: () => Promise.resolve({ requeued: [], superseded: [] }),
      dueJobs: () => Promise.resolve([]),
      stats: () =>
        Promise.resolve({
          byState: { queued: 0, claimed: 1, done: 0, failed: 0 },
          queuedByKind: {},
          oldestQueuedAt: null,
        }),
      list: () => Promise.resolve([job]),
      get: () => Promise.resolve(job),
    };
    const threads: ThreadStore = {
      get: () => Promise.resolve(null),
      ensure: never,
      beginCycle: () => Promise.resolve(1),
      setPhase: () => Promise.resolve(true),
      setClosed: () => Promise.resolve(),
      setHead: () => Promise.resolve(true),
      list: () => Promise.resolve([]),
    };
    const effects: EffectStore = {
      once: async (_thread, _kind, _key, fn) => ({ ran: true, value: await fn() }),
      has: () => Promise.resolve(false),
      record: () => Promise.resolve(true),
    };
    const waits: WaitStore = {
      wait: () => Promise.resolve(),
      resume: () => Promise.resolve([]),
      list: () => Promise.resolve([]),
      takeExpired: () => Promise.resolve([]),
      clear: () => Promise.resolve(0),
    };
    const runtime: RuntimeConfigStore = {
      get: () => Promise.resolve(null),
      getAll: () => Promise.resolve({}),
      set: () => Promise.resolve(),
      clear: () => Promise.resolve(false),
      audit: () => Promise.resolve([]),
    };
    const runs: AgentRunStore = {
      start: never,
      startWithin: () => Promise.resolve(null),
      touch: () => Promise.resolve(true),
      finish: () => Promise.resolve(),
      get: () => Promise.resolve(null),
      listActive: () => Promise.resolve([]),
    };
    const verdicts: VerdictStore = {
      record: () => Promise.resolve(),
      atHead: () => Promise.resolve([]),
      latest: () => Promise.resolve(null),
    };
    const resources: ResourceTracker = {
      register: never,
      release: () => Promise.resolve(),
      extend: () => Promise.resolve(true),
      isNeeded: () => Promise.resolve(false),
    };
    const breakers: BreakerStore = {
      listOpen: () => Promise.resolve([]),
      open: () => Promise.resolve(),
      close: () => Promise.resolve(false),
    };
    const handler: Handler = async (ctx) => {
      await ctx.heartbeat();
      ctx.activity();
      ctx.log.event("job.done", { kind: ctx.job.kind });
      return outcome;
    };
    const handlers = new Map([[job.kind, handler]]);
    const registry: HandlerRegistry = {
      register: (kind, h) => void handlers.set(kind, h),
      get: (kind) => handlers.get(kind),
      kinds: () => [...handlers.keys()],
    };
    const tick: TickTask = {
      id: "queue.reap",
      needs: [],
      run: async () => {
        const reaped = await jobs.reap(300);
        return { summary: "reaped", counts: { requeued: reaped.requeued.length } };
      },
    };

    const log = new MemoryLogger();
    const clock = new FakeClock();
    const claimed = await jobs.claim({ workerId: lease.workerId, includeKinds: registry.kinds() });
    assert.ok(claimed !== null);
    const result = await (registry.get(claimed.job.kind) ?? never())({
      job: claimed.job,
      lease: claimed.lease,
      heartbeat: async () => {
        if (!(await jobs.heartbeat(claimed.lease))) throw new LeaseLostError();
      },
      activity: () => undefined,
      log,
      signal: new AbortController().signal,
      clock,
    });
    assert.equal(await jobs.finish(claimed.lease, result), true);
    assert.deepEqual(log.names(), ["job.done"]);
    assert.equal(
      (await effects.once(job.threadKey, "notice", "k", () => Promise.resolve(1))).ran,
      true,
    );
    const ticked = await tick.run({ log, clock, signal: new AbortController().signal });
    assert.equal(ticked.summary, "reaped");
    assert.ok(
      [threads, waits, runtime, runs, verdicts, resources, breakers].every(
        (s) => typeof s === "object",
      ),
    );
  });
});

describe("FakeClock", () => {
  it("fires timers in due order and only when advanced", async () => {
    const clock = new FakeClock(new Date(1000));
    const fired: string[] = [];
    clock.setTimer(() => fired.push("b"), 20);
    clock.setTimer(() => fired.push("a"), 10);
    clock.setTimer(() => fired.push("never"), 30).cancel();
    const slept = clock.sleep(15).then(() => fired.push("sleep"));
    assert.deepEqual(fired, []);
    clock.advance(25);
    await slept;
    assert.deepEqual(fired, ["a", "b", "sleep"]);
    assert.equal(clock.now().getTime(), 1025);
    assert.equal(clock.pendingTimers, 0);
  });

  it("rejects a sleep when its signal aborts", async () => {
    const clock = new FakeClock();
    const controller = new AbortController();
    const slept = clock.sleep(1000, controller.signal);
    controller.abort(new Error("stop"));
    await assert.rejects(slept, /stop/);
    assert.equal(clock.pendingTimers, 0);
  });
});

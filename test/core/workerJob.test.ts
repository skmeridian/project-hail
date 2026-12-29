import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createHandlerRegistry } from "../../src/core/handlers.js";
import { splitOutcome } from "../../src/core/followUps.js";
import { LogLostError, replanJobWith, runJob } from "../../src/core/jobRunner.js";
import type { JobEnd, JobRunnerDeps } from "../../src/core/jobRunner.js";
import { OwnershipLostError } from "../../src/core/ownershipFence.js";
import {
  LeaseLostError,
  RateLimitedError,
  RepositoryNotListedError,
  RunnersPausedError,
  SupersededError,
  TransientError,
} from "../../src/core/types.js";
import type { ClaimedJob, Handler, JobKind, JsonObject } from "../../src/core/types.js";
import type { RequeueResult } from "../../src/core/types.js";
import { FakeClock } from "../fakes/clock.js";
import { MemoryLogger } from "../fakes/logger.js";
import { MemoryJobStore } from "../fakes/memoryJobStore.js";
import { assertMaySend } from "../../src/util/sendCheck.js";
import { MemoryRetryBudget } from "../fakes/memoryRetryBudget.js";
import { deferred, flush, newJob } from "./support.js";
import { inventedValue } from "../fakes/secrets.js";

/** Assembled at run time, so no literal in the repository has the shape of a credential. */
const INVENTED_PASSWORD = inventedValue("redaction", 14);
const CREDENTIAL_URL = `https://${["hail-bot", INVENTED_PASSWORD].join(":")}@example.com`;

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
      const claimed = await store.claim({ workerId: WORKER, includeKinds: [claimKind] });
      assert.ok(claimed !== null);
      return claimed;
    },
  };
}

/** The queued notice jobs: what a person will be told. */
async function notices(r: Rig) {
  return r.store.list({ states: ["queued"], kinds: ["run.notice"] });
}

/** Claims a job of another thread, whatever still waits in the queue. */
async function otherJob(r: Rig): Promise<ClaimedJob> {
  const { jobId } = await r.store.enqueue(newJob("comment", 2));
  const claimed = await r.store.claim({ workerId: WORKER });
  assert.equal(claimed?.job.id, jobId);
  return claimed;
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

  it("tells the metrics hook about every run once, whatever came of it, and survives its throw", async () => {
    let next: () => ReturnType<Handler> = () => Promise.resolve({ kind: "done", summary: "x" });
    const r = rig(() => {
      r.clock.advance(1500);
      return next();
    });
    const ends: JobEnd[] = [];
    const deps = r.deps({ onJobEnd: (end) => void ends.push(end) });
    await runJob(deps, await r.claim());
    next = () => Promise.reject(new TransientError("again"));
    await runJob(deps, await r.claim());
    assert.deepEqual(ends, [
      { kind: "comment", result: "done", durationMs: 1500 },
      { kind: "comment", result: "retry", durationMs: 1500 },
    ]);

    next = () => Promise.resolve({ kind: "done", summary: "x" });
    const throws = () => {
      throw new Error("invented");
    };
    assert.equal(await runJob(r.deps({ onJobEnd: throws }), await otherJob(r)), "done");
    assert.ok(r.log.names().includes("job.end-hook.failed"));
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

  it("stores the notice job in the same store write as the failure", async () => {
    const r = rig(() => Promise.reject(new Error("boom")));
    const claimed = await r.claim();
    const writes: string[] = [];
    const spy = Object.assign(Object.create(r.store) as MemoryJobStore, {
      fail: (...args: Parameters<MemoryJobStore["fail"]>) => {
        writes.push(`fail+${(args[1].followUps ?? []).map((job) => job.kind).join(",")}`);
        return r.store.fail(...args);
      },
      enqueue: () => {
        writes.push("enqueue");
        return Promise.reject(new Error("the notice must not be a separate enqueue"));
      },
    });
    // The hook throws: a notice that depended on it would be lost.
    const onJobError = () => Promise.reject(new Error("hook down"));
    assert.equal(await runJob(r.deps({ store: spy, onJobError }), claimed), "failed");
    assert.deepEqual(writes, ["fail+run.notice"]);
    const queued = await notices(r);
    assert.equal(queued.length, 1);
    assert.equal(queued[0]?.threadKey, claimed.job.threadKey);
    assert.deepEqual(queued[0]?.payload, {
      notice: "job-failed",
      failedJobId: claimed.job.id,
      failedKind: "comment",
      reason: "handler-error",
    });
  });

  it("queues one notice when the same step fails again before the notice was posted", async () => {
    const r = rig(() => Promise.resolve({ kind: "failed", summary: "nope", reason: "gate" }));
    assert.equal(await runJob(r.deps(), await r.claim()), "failed");
    assert.equal(await runJob(r.deps(), await r.claim()), "failed");
    assert.equal((await notices(r)).length, 1);
  });

  it("queues a new notice when the same step fails at a new head", async () => {
    const r = rig(() => Promise.resolve({ kind: "failed", summary: "nope", reason: "gate" }));
    const first = "a".repeat(40);
    const second = "b".repeat(40);
    assert.equal(await runJob(r.deps(), await r.claim("comment", { headSha: first })), "failed");
    assert.equal(await runJob(r.deps(), await r.claim("comment", { headSha: first })), "failed");
    assert.equal(await runJob(r.deps(), await r.claim("comment", { headSha: second })), "failed");
    assert.deepEqual((await notices(r)).map((job) => job.payload["headSha"]).sort(), [
      first,
      second,
    ]);
  });

  it("gives a failed notice job no notice of its own", async () => {
    const r = rig(() => Promise.reject(new Error("cannot post")), "run.notice");
    const claimed = await r.claim();
    assert.equal(await runJob(r.deps(), claimed), "failed");
    assert.deepEqual(await notices(r), []);
    const logged = r.log.events.find((entry) => entry.name === "job.failed");
    assert.equal(logged?.fields["notice_queued"], false);
  });

  it("uses the injected notice builder, and fails the job even when the builder throws", async () => {
    const r = rig(() => Promise.reject(new Error("boom")));
    const custom = newJob("run.notice", 1, { custom: true }, ":custom");
    assert.equal(await runJob(r.deps({ failureNotice: () => custom }), await r.claim()), "failed");
    assert.deepEqual((await notices(r))[0]?.payload, { custom: true });
  });

  it("stores a generic notice in the failure's own write when the notice builder throws", async () => {
    const r = rig(() => Promise.reject(new Error("boom")));
    class BuilderBug extends Error {
      override name = "BuilderBug";
    }
    const broken = () => {
      throw new BuilderBug(`secret text ${CREDENTIAL_URL}`);
    };
    const writes: string[] = [];
    const store = Object.assign(Object.create(r.store) as MemoryJobStore, {
      fail: (...args: Parameters<MemoryJobStore["fail"]>) => {
        writes.push(`fail+${(args[1].followUps ?? []).map((j) => j.kind).join(",")}`);
        return r.store.fail(...args);
      },
    });
    const claimed = await r.claim();
    assert.equal(await runJob(r.deps({ store, failureNotice: broken }), claimed), "failed");
    assert.equal((await row(r, claimed.job.id)).state, "failed");
    assert.deepEqual(writes, ["fail+run.notice"]);
    const queued = await notices(r);
    assert.equal(queued.length, 1, "a stop never ends with zero notices");
    // What stopped, why (a class, never message text), and what a person can do.
    assert.deepEqual(queued[0]?.payload, {
      notice: "job-failed",
      failedJobId: claimed.job.id,
      failedKind: "comment",
      reason: "internal-error",
      errorClass: "BuilderBug",
      humanAction: "retry",
    });
    assert.ok(!JSON.stringify(queued[0]).includes("secret text"));
    assert.ok(r.log.names().includes("job.notice.build-failed"));
    const logged = r.log.events.find((entry) => entry.name === "job.failed");
    assert.equal(logged?.fields["notice_queued"], true);
  });

  it("names only a plain identifier as the error class, and never loops on a notice job", async () => {
    const r = rig(() => Promise.reject(new Error("boom")));
    const odd = () => {
      throw Object.assign(new Error("x"), { name: "<!-- hail: x --> @alice" });
    };
    await runJob(r.deps({ failureNotice: odd }), await r.claim());
    assert.equal((await notices(r))[0]?.payload["errorClass"], "Error");
    const n = rig(() => Promise.reject(new Error("cannot post")), "run.notice");
    await runJob(n.deps({ failureNotice: odd }), await n.claim());
    assert.deepEqual(await notices(n), []);
  });

  it("treats a return value that is not an outcome as a failure, never as success", async () => {
    const r = rig((() => Promise.resolve({ ok: true })) as unknown as Handler);
    const claimed = await r.claim();
    assert.equal(await runJob(r.deps(), claimed), "failed");
    assert.equal((await row(r, claimed.job.id)).outcome?.reason, "handler-error");
  });

  it("fails an unclassified throw, redacts the stored error and calls the hook", async () => {
    const r = rig(() => Promise.reject(new Error(`push to ${CREDENTIAL_URL}/x failed`)));
    const claimed = await r.claim();
    assert.equal(await runJob(r.deps(), claimed), "failed");
    const job = await row(r, claimed.job.id);
    assert.equal(job.state, "failed");
    assert.ok(job.error !== null && !job.error.includes(INVENTED_PASSWORD));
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

  it("measures the age of a job from the end of a wait that is not counted", async () => {
    const minutes = (count: number) => count * 60_000;
    let gone = true;
    const r: Rig = rig(() => {
      const now = r.clock.now().getTime();
      return Promise.reject(
        gone
          ? new RepositoryNotListedError(
              new Date(now + minutes(5)),
              new Date(now + minutes(14 * 24 * 60)),
            )
          : new RateLimitedError("slow down", new Date(now + minutes(60))),
      );
    });
    const claimed = await r.claim();
    const again = async () => {
      const next = await r.store.claim({ workerId: WORKER, includeKinds: ["comment"] });
      assert.ok(next !== null);
      const result = await runJob(r.deps(), next);
      return [result, (await row(r, next.job.id)).attempts];
    };
    assert.equal(await runJob(r.deps(), claimed), "requeued");
    r.clock.advance(minutes(3 * 24 * 60));
    assert.deepEqual(await again(), ["requeued", 0], "still gone after three days");
    gone = false;
    // The first rate limit after the return, and those of the next day.
    for (let hour = 0; hour < 24; hour += 1) {
      r.clock.advance(minutes(60));
      assert.deepEqual(await again(), ["requeued", 0], `hour ${String(hour)}`);
    }
    r.clock.advance(minutes(60));
    assert.deepEqual(await again(), ["retry", 1], "older than a day again");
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

  it("ends a job whose plan went stale and queues the re-plan in the same write", async () => {
    const stale = Object.assign(new Error("the head moved"), { retryClass: "replan" as const });
    const r = rig(() => Promise.reject(stale));
    const claimed = await r.claim();
    assert.equal(await runJob(r.deps(), claimed), "superseded");
    const job = await row(r, claimed.job.id);
    assert.equal(job.outcome?.kind, "superseded");
    assert.equal(job.outcome.reason, "head-moved");
    // The same work again on the same thread, exactly once.
    const queued = await r.store.list({ states: ["queued"] });
    assert.deepEqual(
      queued.map((j) => [j.kind, j.threadKey, j.dedupeKey]),
      [[claimed.job.kind, claimed.job.threadKey, `${claimed.job.threadKey}:comment:replan`]],
    );
    assert.deepEqual(queued[0]?.payload, claimed.job.payload);
    // Not a failure: no notice, no hook.
    assert.deepEqual(await notices(r), []);
    assert.deepEqual(r.hookCalls, []);
    assert.ok(r.log.names().includes("job.replan"));
  });

  it("re-plans with the fresh head and without the facts bound to the old one", async () => {
    const stale = Object.assign(new Error("the head moved"), { retryClass: "replan" as const });
    const r = rig(() => Promise.reject(stale), "run.merge");
    const payload = { headSha: "aaa111", verdictId: "v-1", mode: "direct" };
    const replanJob = replanJobWith({ "run.merge": ["verdictId"] });
    const headReader = { headOf: () => Promise.resolve("bbb222") };
    const claimed = await r.claim("run.merge", payload);
    assert.equal(await runJob(r.deps({ replanJob, headReader }), claimed), "superseded");
    const queued = await r.store.list({ states: ["queued"] });
    assert.deepEqual(queued[0]?.payload, { headSha: "bbb222", mode: "direct" });

    // The default builder declares no bound fields but still never copies the old head.
    const d = rig(() => Promise.reject(stale), "run.merge");
    const again = await d.claim("run.merge", payload);
    assert.equal(await runJob(d.deps({ headReader }), again), "superseded");
    const second = await d.store.list({ states: ["queued"] });
    assert.deepEqual(second[0]?.payload, { headSha: "bbb222", verdictId: "v-1", mode: "direct" });
  });

  it("re-plans naming no head when the fresh head cannot be read", async () => {
    const stale = Object.assign(new Error("the head moved"), { retryClass: "replan" as const });
    const payload = { headSha: "aaa111", verdictId: "v-1", mode: "direct" };
    const replanJob = replanJobWith({ "run.merge": ["verdictId"] });
    const readers = [
      undefined,
      { headOf: () => Promise.resolve(null) },
      { headOf: () => Promise.reject(new Error("db down")) },
    ];
    const logged: string[] = [];
    for (const headReader of readers) {
      const r = rig(() => Promise.reject(stale), "run.merge");
      const claimed = await r.claim("run.merge", payload);
      const deps = r.deps({ replanJob, ...(headReader === undefined ? {} : { headReader }) });
      assert.equal(await runJob(deps, claimed), "superseded");
      const queued = await r.store.list({ states: ["queued"] });
      assert.deepEqual(queued[0]?.payload, { mode: "direct" });
      logged.push(...r.log.names());
    }
    assert.ok(logged.includes("job.replan.head-unreadable"));
  });

  it("fails the job with one notice when the re-plan builder throws", async () => {
    const stale = Object.assign(new Error("the head moved"), { retryClass: "replan" as const });
    const r = rig(() => Promise.reject(stale));
    const replanJob = () => {
      throw new Error("builder bug");
    };
    const claimed = await r.claim();
    assert.equal(await runJob(r.deps({ replanJob }), claimed), "failed");
    const job = await row(r, claimed.job.id);
    assert.equal(job.state, "failed");
    assert.equal(job.outcome?.reason, "replan-build-failed");
    const queued = await notices(r);
    assert.equal(queued.length, 1, "a thread never stalls without a notice");
    assert.equal(queued[0]?.payload["reason"], "replan-build-failed");
    assert.ok(r.log.names().includes("job.replan.build-failed"));
  });

  it("fails the job with one notice when the re-plan builder returns no job", async () => {
    const stale = Object.assign(new Error("the head moved"), { retryClass: "replan" as const });
    const r = rig(() => Promise.reject(stale));
    const claimed = await r.claim();
    assert.equal(await runJob(r.deps({ replanJob: () => null }), claimed), "failed");
    const job = await row(r, claimed.job.id);
    assert.equal(job.state, "failed");
    assert.equal(job.outcome?.reason, "replan-not-built");
    const queued = await notices(r);
    assert.equal(queued.length, 1, "a stale plan never ends with nothing queued and nobody told");
    assert.equal(queued[0]?.payload["reason"], "replan-not-built");
    assert.ok(r.log.names().includes("job.replan.not-built"));
    assert.equal(r.log.names().includes("job.replan"), false);
  });

  it("queues no re-plan when the stale job's write lost the lease", async () => {
    const stale = Object.assign(new Error("the head moved"), { retryClass: "replan" as const });
    const r = rig(async (ctx) => {
      await r.store.supersede(ctx.job.id, "newer head");
      throw stale;
    });
    const claimed = await r.claim();
    assert.equal(await runJob(r.deps(), claimed), "lease-lost");
    assert.deepEqual(await r.store.list({ states: ["queued"] }), []);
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

  it("lets nothing be sent while the lease cannot be read, and runs the job again", async () => {
    let sent = 0;
    const r = rig(async () => {
      await assertMaySend();
      sent += 1;
      return { kind: "done", summary: "sent" };
    });
    const heartbeat = r.store.heartbeat.bind(r.store);
    r.store.heartbeat = () => Promise.reject(new Error("the database is away"));
    assert.equal(await runJob(r.deps(), await r.claim()), "retry");
    assert.equal(sent, 0);
    r.store.heartbeat = heartbeat;
    r.clock.advance(3_600_000);
    assert.equal(await runJob(r.deps(), await r.claim()), "done");
    assert.equal(sent, 1);
  });

  it("does not call the failure hook when the failed write lost the lease", async () => {
    const r = rig(async (ctx) => {
      await r.store.supersede(ctx.job.id, "newer head");
      throw new Error("boom");
    });
    const claimed = await r.claim();
    assert.equal(await runJob(r.deps(), claimed), "lease-lost");
    assert.deepEqual(r.hookCalls, []);
    assert.deepEqual(await notices(r), [], "a lost lease queues no notice either");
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
  const at = (head: string | null) => ({ headOf: () => Promise.resolve(head) });
  const scope = (head: string, step = "comment") => ({
    threadKey: "octo-org/widgets#1",
    head,
    step,
  });

  async function spendOn(r: Rig, budget: MemoryRetryBudget, head: string | null, kind?: JobKind) {
    // The payload names another head on purpose: it must not be what selects the budget.
    const claimed = await r.claim(kind, { headSha: "payload-head" });
    const result = await runJob(r.deps({ retryBudget: budget, headReader: at(head) }), claimed);
    // Make the next enqueue a new row, as a fresh event for the same head would.
    if (result === "retry") await r.store.supersedeQueued(claimed.job.threadKey, "test");
    return result;
  }

  /** One job with an agent, run again and again on workers that stop during it, each for `reason`. */
  async function interrupted(reason: Error | undefined, extra: Partial<JobRunnerDeps> = {}) {
    const r = rig(() => Promise.reject(new Error("aborted")), "run.internal-review");
    const budget = new MemoryRetryBudget();
    let claimed: ClaimedJob | null = await r.claim();
    const again = async (head: string | null = "aaa111"): Promise<string> => {
      assert.ok(claimed !== null, "the job can be claimed");
      const shutdown = AbortSignal.abort(reason);
      const deps = { shutdown, retryBudget: budget, headReader: at(head), ...extra };
      const end = await runJob(r.deps(deps), claimed);
      r.clock.advance(3_600_000);
      claimed = await r.store.claim({ workerId: WORKER, includeKinds: ["run.internal-review"] });
      return end;
    };
    return { r, budget, again };
  }

  it("gives a job back three times when its worker lost its log, then counts the attempts", async () => {
    const { r, budget, again } = await interrupted(new LogLostError());
    const ends = [];
    for (let i = 0; i < 3; i += 1) ends.push(await again());
    assert.deepEqual(ends, ["requeued", "requeued", "requeued"]);
    assert.equal(await budget.read(scope("aaa111", "run.internal-review"), "attempt"), 0);
    assert.equal(await again("bbb222"), "requeued", "a new commit starts afresh");
    assert.equal(await again(), "retry");
    assert.equal(await again(), "failed");
    assert.equal((await notices(r)).length, 1);
  });

  it("counts a lost log also when the head is unknown or unreadable, and at once without a count", async () => {
    const unreadable = { headOf: () => Promise.reject(new Error("the database is away")) };
    for (const extra of [{ headReader: at(null) }, { headReader: unreadable }]) {
      const { again } = await interrupted(new LogLostError(), extra);
      const ends = [];
      for (let i = 0; i < 5; i += 1) ends.push(await again());
      assert.deepEqual(ends, ["requeued", "requeued", "requeued", "retry", "failed"]);
    }
    const away = () => Promise.reject(new Error("the database is away"));
    const { again } = await interrupted(new LogLostError(), {
      retryBudget: { read: away, spend: away },
    });
    assert.deepEqual([await again(), await again()], ["retry", "failed"]);
  });

  it("counts a step that stops at its signal under a lost log, and names the reason in words", async () => {
    const shutdown = new AbortController();
    const seen: unknown[] = [];
    const r = rig((ctx) => {
      shutdown.abort(new LogLostError());
      seen.push(shutdown.signal.reason);
      ctx.signal.throwIfAborted();
      return Promise.resolve({ kind: "done", summary: "went on" });
    }, "run.internal-review");
    const budget = new MemoryRetryBudget();
    const claimed = await r.claim();
    const deps = { shutdown: shutdown.signal, retryBudget: budget, headReader: at("aaa111") };
    assert.equal(await runJob(r.deps(deps), claimed), "requeued");
    assert.equal(await budget.read(scope("aaa111", "run.internal-review#log-lost"), "attempt"), 1);
    assert.equal(await budget.read(scope("aaa111", "run.internal-review"), "attempt"), 0);
    assert.ok(seen[0] instanceof Error);
    assert.equal(seen[0].message, "the worker cannot write its log");
    const texts = JSON.stringify([await row(r, claimed.job.id), r.log.events]);
    assert.match(texts, /worker is shutting down/);
    assert.doesNotMatch(texts, /undefined/);
  });

  it("never charges an interruption by a person or a service manager", async () => {
    const { budget, again } = await interrupted(undefined);
    for (let i = 0; i < 20; i += 1) {
      assert.equal(await again(), "requeued");
    }
    for (const step of ["run.internal-review", "run.internal-review#log-lost"]) {
      assert.equal(await budget.read(scope("aaa111", step), "attempt"), 0);
    }
  });

  it("does not give a new job row at the same head a fresh budget, and resets on a new head", async () => {
    const r = rig(failing);
    const budget = new MemoryRetryBudget();
    const results: string[] = [];
    for (let i = 0; i < 6; i += 1) results.push(await spendOn(r, budget, "aaa111"));
    assert.deepEqual(results, ["retry", "retry", "retry", "retry", "retry", "failed"]);
    assert.equal(r.hookCalls.length, 1);
    assert.equal(await spendOn(r, budget, "bbb222"), "retry");
  });

  it("takes the head from the snapshot reader, never from the payload", async () => {
    const r = rig(failing);
    const budget = new MemoryRetryBudget();
    await spendOn(r, budget, "aaa111");
    await spendOn(r, budget, "bbb222");
    assert.equal(await budget.read(scope("aaa111"), "attempt"), 1);
    assert.equal(await budget.read(scope("bbb222"), "attempt"), 1);
    assert.equal(await budget.read(scope("payload-head"), "attempt"), 0);
    assert.equal(await budget.read(scope(""), "attempt"), 0);
  });

  it("gives jobs with no known head no shared budget: each is bound by its own lease", async () => {
    const r = rig(failing);
    const budget = new MemoryRetryBudget();
    // Five other failures with no head must not use up this job's attempts.
    for (let i = 0; i < 6; i += 1) assert.equal(await spendOn(r, budget, null), "retry");
    assert.equal(await budget.read(scope(""), "attempt"), 0);
    const throwing = { headOf: () => Promise.reject(new Error("snapshot down")) };
    const claimed = await r.claim();
    assert.equal(
      await runJob(r.deps({ retryBudget: budget, headReader: throwing }), claimed),
      "retry",
    );
  });

  it("spends only after the fenced write was applied", async () => {
    const budget = new MemoryRetryBudget();
    const order: string[] = [];
    const r = rig(failing);
    const claimed = await r.claim();
    const spy = Object.assign(Object.create(r.store) as MemoryJobStore, {
      fail: async (...args: Parameters<MemoryJobStore["fail"]>) => {
        order.push(`fail:${String(await budget.read(scope("aaa111"), "attempt"))}`);
        return r.store.fail(...args);
      },
    });
    const deps = r.deps({ store: spy, retryBudget: budget, headReader: at("aaa111") });
    assert.equal(await runJob(deps, claimed), "retry");
    assert.deepEqual(order, ["fail:0"], "nothing was spent before the write");
    assert.equal(await budget.read(scope("aaa111"), "attempt"), 1);

    // A worker that lost its lease spends nothing: the store recorded no attempt.
    const lost = rig(async (ctx) => {
      await lost.store.supersede(ctx.job.id, "newer head");
      throw new TransientError("db busy");
    });
    const lostClaim = await lost.claim();
    const lostDeps = lost.deps({ retryBudget: budget, headReader: at("ccc333") });
    assert.equal(await runJob(lostDeps, lostClaim), "lease-lost");
    assert.equal(await budget.read(scope("ccc333"), "attempt"), 0);
  });

  it("retries an agent step once per head, then fails with one notice", async () => {
    const r = rig(failing, "run.fixer");
    const budget = new MemoryRetryBudget();
    const results: string[] = [];
    for (let i = 0; i < 2; i += 1) results.push(await spendOn(r, budget, "aaa111", "run.fixer"));
    assert.deepEqual(results, ["retry", "failed"]);
    assert.equal((await notices(r)).length, 1);
    // A third job row at the same head starts exhausted; a new head gets its one retry.
    assert.equal(await spendOn(r, budget, "aaa111", "run.fixer"), "failed");
    assert.equal(await spendOn(r, budget, "bbb222", "run.fixer"), "retry");
    assert.equal(await budget.read(scope("aaa111", "run.fixer"), "attempt"), 3);
  });

  it("records each idle-killed run's usage and bounds repeated kills with one notice", async () => {
    let settledUsage = 0;
    const r = rig(() => {
      // The handler settles the killed run before it reports the transient stop.
      settledUsage += 1;
      return Promise.reject(new TransientError("the agent stopped producing output"));
    }, "run.fixer");
    const budget = new MemoryRetryBudget();
    const results = [
      await spendOn(r, budget, "aaa111", "run.fixer"),
      await spendOn(r, budget, "aaa111", "run.fixer"),
    ];

    assert.deepEqual(results, ["retry", "failed"]);
    assert.equal(settledUsage, 2);
    assert.equal((await notices(r)).length, 1);
  });

  it("bounds an agent step by its lease attempts when no ledger is configured", async () => {
    const r = rig(failing, "run.fixer");
    const claimed = await r.claim("run.fixer");
    assert.equal(await runJob(r.deps(), claimed), "retry");
    r.clock.advance(60_000);
    const again = await r.store.claim({ workerId: WORKER, includeKinds: ["run.fixer"] });
    assert.ok(again !== null);
    assert.equal(await runJob(r.deps(), again), "failed");
  });

  it("does not count waiting for a budget to open again", async () => {
    let untilReset = true;
    const r = rig(() => {
      const opens = new Date(r.clock.now().getTime() + 60_000);
      return Promise.reject(new RunnersPausedError("used up", opens, { untilReset }));
    });
    const budget = new MemoryRetryBudget();
    await spendOn(r, budget, "aaa111");
    assert.equal(await budget.read(scope("aaa111"), "not-now"), 0);
    await r.store.supersedeQueued("octo-org/widgets#1", "test");
    untilReset = false;
    await spendOn(r, budget, "bbb222");
    assert.equal(await budget.read(scope("bbb222"), "not-now"), 1, "another pause is counted");
  });

  it("bounds refunded re-queues by count", async () => {
    const r = rig(() => Promise.reject(new RunnersPausedError("paused")));
    const budget = new MemoryRetryBudget();
    const policy = {
      maxAttempts: 6,
      maxAgentAttempts: 2,
      backoffStepSeconds: 45,
      backoffCapSeconds: 300,
      pausedDelaySeconds: 60,
      minNotNowDelaySeconds: 5,
      maxNotNowDelaySeconds: 3600,
      notNowBudgetSeconds: 86_400,
      maxNotNowRequeues: 2,
    };
    const claimed = await r.claim();
    const deps = r.deps({ retryBudget: budget, headReader: at("aaa111"), retryPolicy: policy });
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

  /** A store that answers a deferral with `result`, and refuses a finish because the repository is lost. */
  const deferring = (r: Rig, result: RequeueResult): MemoryJobStore =>
    Object.assign(Object.create(r.store) as MemoryJobStore, {
      finish: () => Promise.reject(new OwnershipLostError("r")),
      requeueWithoutAttempt: () => Promise.resolve(result),
    });

  it("reports a deferral that stopped the job as failed, and one that met a twin as superseded", async () => {
    const paused: Handler = () => Promise.reject(new RunnersPausedError("paused"));
    const lost: Handler = () => Promise.resolve({ kind: "done", summary: "too late" });
    for (const handler of [paused, lost]) {
      const stopped = rig(handler);
      const store = deferring(stopped, "exhausted");
      assert.equal(await runJob(stopped.deps({ store }), await stopped.claim()), "failed");
      assert.deepEqual(stopped.hookCalls, ["1:requeue-limit"]);
      const failed = stopped.log.events.filter(({ name }) => name === "job.failed");
      assert.deepEqual(
        failed.map(({ fields }) => fields["reason"]),
        ["requeue-limit"],
      );

      const twin = rig(handler);
      const twinned = deferring(twin, "superseded");
      assert.equal(await runJob(twin.deps({ store: twinned }), await twin.claim()), "superseded");
      assert.deepEqual(twin.hookCalls, []);

      for (const { log } of [stopped, twin]) {
        assert.ok(!log.names().includes("job.requeued"));
        assert.ok(!log.names().includes("job.handed-back"));
      }
    }
  });

  it("falls back to the lease's attempt count when the ledger is unreadable", async () => {
    const r = rig(failing);
    const claimed = await r.claim();
    const broken = {
      read: () => Promise.reject(new Error("ledger down")),
      spend: () => Promise.reject(new Error("ledger down")),
    };
    const deps = r.deps({ retryBudget: broken, headReader: at("aaa111") });
    assert.equal(await runJob(deps, claimed), "retry");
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

  it("hands the follow-ups to the one finish call and never enqueues them separately", async () => {
    const r = rig(() =>
      Promise.resolve({ kind: "done", summary: "passed", followUps: [followUp] }),
    );
    const order: string[] = [];
    const spy = Object.assign(Object.create(r.store) as MemoryJobStore, {
      enqueue: () => {
        order.push("enqueue");
        return Promise.reject(new Error("follow-ups must not be a separate enqueue"));
      },
      finish: (...args: Parameters<MemoryJobStore["finish"]>) => {
        order.push(`finish+${String((args[2] ?? []).length)}`);
        return r.store.finish(...args);
      },
    });
    const claimed = await r.claim();
    assert.equal(await runJob(r.deps({ store: spy }), claimed), "done");
    assert.deepEqual(order, ["finish+1"]);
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

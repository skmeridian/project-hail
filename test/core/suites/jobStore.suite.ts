// The behavioural contract of the job queue, written once and run against
// both the Postgres store and the in-memory fake.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { JobStoreExt, JobStoreOptions } from "../../../src/core/storeTypes.js";
import type { ClaimedJob, JobKind, JsonObject, NewJob } from "../../../src/core/types.js";

/** One store under test, plus control over its notion of time. */
export interface JobStoreHarness {
  readonly store: JobStoreExt;
  /** The store's current time. */
  now(): Date;
  /** Makes every stored time `seconds` older, which is how a test "waits". */
  age(seconds: number): Promise<void>;
}

/** Builds an empty store for one test. */
export type MakeJobStore = (options?: JobStoreOptions) => Promise<JobStoreHarness>;

const T1 = "octo-org/widgets#1";
const T2 = "octo-org/widgets#2";
const T3 = "octo-org/widgets#3";

function job(
  threadKey: string,
  kind: JobKind,
  payload: JsonObject = {},
  discriminator?: string,
): NewJob {
  const suffix = discriminator === undefined ? "" : `:${discriminator}`;
  return { kind, threadKey, dedupeKey: `${threadKey}:${kind}${suffix}`, payload };
}

async function mustClaim(store: JobStoreExt, workerId = "host-a:1"): Promise<ClaimedJob> {
  const claimed = await store.claim({ workerId });
  assert.ok(claimed, "expected a claimable job");
  return claimed;
}

const DONE = { kind: "done", summary: "ok" } as const;

/** Registers the suite under `name`. */
export function jobStoreSuite(name: string, make: MakeJobStore): void {
  describe(`${name}: ingest and enqueue`, () => {
    it("records a delivery once and enqueues nothing on a replay", async () => {
      const { store } = await make();
      const delivery = {
        deliveryId: "d-1",
        event: "pull_request",
        action: "opened",
        repo: "octo-org/widgets",
        payload: { n: 1 },
      };
      const first = await store.ingest(delivery, [job(T1, "pr.opened"), job(T2, "pr.opened")]);
      assert.equal(first.duplicate, false);
      assert.deepEqual(
        first.jobs.map((entry) => entry.created),
        [true, true],
      );
      const replay = await store.ingest(delivery, [job(T3, "pr.opened")]);
      assert.equal(replay.duplicate, true);
      assert.deepEqual(replay.jobs, []);
      // The same delivery id from another forge instance is a different delivery.
      const other = await store.ingest({ ...delivery, forgeId: "forge-b" }, []);
      assert.equal(other.duplicate, false);
      assert.equal((await store.ingest({ ...delivery, forgeId: "forge-b" }, [])).duplicate, true);
      const all = await store.list();
      assert.equal(all.length, 2);
      assert.ok(all.every((entry) => entry.deliveryId === "d-1"));
      assert.equal((await store.list({ threadKey: T3 })).length, 0);
    });

    it("returns ingest results in the order the jobs were given", async () => {
      const { store } = await make();
      const result = await store.ingest(
        { deliveryId: "d-2", event: "push", action: null, repo: null, payload: {} },
        [job(T2, "push"), job(T1, "push")],
      );
      const [second, first] = result.jobs;
      assert.ok(first && second);
      assert.equal((await store.get(second.jobId))?.threadKey, T2);
      assert.equal((await store.get(first.jobId))?.threadKey, T1);
    });

    it("merges into the queued row with the same dedupe key and keeps fields the newer payload lacks", async () => {
      const { store } = await make();
      const first = await store.enqueue(
        job(T1, "run.merge", { head: "aaa", resume: "after-sync" }),
      );
      const second = await store.enqueue(job(T1, "run.merge", { head: "bbb" }));
      assert.equal(first.created, true);
      assert.equal(second.created, false);
      assert.equal(second.jobId, first.jobId);
      const stored = await store.get(first.jobId);
      assert.deepEqual(stored?.payload, { head: "bbb", resume: "after-sync" });
      assert.equal((await store.stats()).byState.queued, 1);
    });

    it("uses the kind's own payload merge when one is configured", async () => {
      const { store } = await make({
        payloadMerge: {
          push: (queued, incoming) => ({
            ...incoming,
            count: Number(queued["count"] ?? 1) + 1,
          }),
        },
      });
      const first = await store.enqueue(job(T1, "push", { ref: "main" }));
      await store.enqueue(job(T1, "push", { ref: "main" }));
      await store.enqueue(job(T1, "push", { ref: "main" }));
      assert.deepEqual((await store.get(first.jobId))?.payload, { ref: "main", count: 3 });
    });

    it("enqueues on an idle thread only while nothing happened there since the caller looked", async () => {
      const { store } = await make();
      const seen = async () => (await store.list({ threadKey: T1 })).map(({ id }) => id);
      const plan = job(T1, "pr.synchronize");
      const run = async (kind: JobKind): Promise<void> => {
        const claimed = await store.claim({ workerId: "host-a:1", includeKinds: [kind] });
        assert.ok(claimed);
        assert.equal(await store.enqueueIfIdle(plan, await seen()), false, "one is claimed");
        await store.finish(claimed.lease, DONE);
      };
      await store.enqueue(job(T2, "run.merge"));
      assert.equal(
        await store.enqueueIfIdle(plan, await seen()),
        true,
        "another thread is no matter",
      );
      assert.equal(await store.enqueueIfIdle(plan, await seen()), false, "one is queued");
      assert.equal(await store.enqueueIfIdle(job(T1, "comment"), await seen()), false, "any kind");
      await run("pr.synchronize");

      const before = await seen();
      assert.equal(await store.enqueueIfIdle(plan, []), false, "one the caller did not see");
      await store.enqueue(job(T1, "comment"));
      await run("comment");
      assert.equal(
        await store.enqueueIfIdle(plan, before),
        false,
        "one was queued, claimed and finished in between",
      );
      const [newest] = await seen();
      assert.ok(newest);
      // An older id can become visible after a newer one: it counts all the same.
      assert.equal(await store.enqueueIfIdle(plan, [newest]), false, "an older one was not seen");
      assert.equal((await store.list({ threadKey: T1, states: ["queued"] })).length, 0);
      assert.equal(await store.enqueueIfIdle(plan, await seen()), true);
    });

    it("lets a claimed job have exactly one queued twin", async () => {
      const { store } = await make();
      const original = await store.enqueue(job(T1, "run.fixer", { round: 1 }));
      const claimed = await mustClaim(store);
      assert.equal(claimed.job.id, original.jobId);
      const twin = await store.enqueue(job(T1, "run.fixer", { round: 2 }));
      assert.equal(twin.created, true);
      assert.notEqual(twin.jobId, original.jobId);
      const again = await store.enqueue(job(T1, "run.fixer", { round: 3 }));
      assert.equal(again.created, false);
      assert.equal(again.jobId, twin.jobId);
      const stats = await store.stats();
      assert.equal(stats.byState.claimed, 1);
      assert.equal(stats.byState.queued, 1);
    });

    it("keeps the later run time when an enqueue merges into a queued job", async () => {
      const harness = await make();
      const { store } = harness;
      const later = new Date(harness.now().getTime() + 600_000);
      await store.enqueueAt(job(T1, "run.merge"), later);
      // A plain enqueue must not cut the delay short.
      await store.enqueue(job(T1, "run.merge", { headSha: "aaa" }));
      assert.equal(await store.claim({ workerId: "w" }), null);
      assert.equal((await store.list())[0]?.availableAt.getTime(), later.getTime());
      // A later time extends it.
      await store.enqueue(job(T2, "run.merge"));
      await store.enqueueAt(job(T2, "run.merge"), later);
      assert.equal(await store.claim({ workerId: "w" }), null);
      await harness.age(700);
      assert.ok(await store.claim({ workerId: "w" }));
    });
  });

  describe(`${name}: jobs that never finish`, () => {
    const notice = (stopped: { id: string; threadKey: string }, reason: string): NewJob[] => [
      {
        kind: "comment",
        threadKey: stopped.threadKey,
        dedupeKey: `${stopped.threadKey}:notice:${stopped.id}`,
        payload: { stoppedJob: stopped.id, reason },
      },
    ];

    /** Claims the next job and lets its worker die: no write, then the lease is reaped. */
    async function claimAndDie(harness: JobStoreHarness): Promise<ClaimedJob> {
      const claimed = await mustClaim(harness.store);
      await harness.age(400);
      await harness.store.reap(300);
      return claimed;
    }

    it("stops a job at claim once its attempts are used up and enqueues its notice", async () => {
      const harness = await make({ maxAttempts: 2, maxAbandonedClaims: 100, onExhausted: notice });
      const { store } = harness;
      const { jobId } = await store.enqueue(job(T1, "run.fixer"));
      await claimAndDie(harness);
      await claimAndDie(harness);

      // The third claim does not hand the job out again; it hands out the notice.
      const next = await mustClaim(store);
      assert.equal(next.job.kind, "comment");
      assert.deepEqual(next.job.payload, { stoppedJob: jobId, reason: "attempts-exhausted" });
      const stopped = await store.get(jobId);
      assert.equal(stopped?.state, "failed");
      assert.equal(stopped.outcome?.kind, "failed");
      assert.equal(stopped.outcome.reason, "attempts-exhausted");
      assert.equal(stopped.attempts, 2);
      assert.ok(stopped.finishedAt instanceof Date);
    });

    it("stops a step whose claims keep being abandoned, even for a fresh job", async () => {
      const harness = await make({ maxAttempts: 100, maxAbandonedClaims: 2, onExhausted: notice });
      const { store } = harness;
      await store.enqueue(job(T1, "run.fixer", { headSha: "aaa" }));
      await claimAndDie(harness);
      await claimAndDie(harness);
      await store.supersedeQueued(T1, "replaced");
      const fresh = await store.enqueue(job(T1, "run.fixer", { headSha: "aaa" }, "again"));
      assert.equal(fresh.created, true);

      const next = await mustClaim(store);
      assert.equal(next.job.kind, "comment");
      assert.equal(next.job.payload["reason"], "claims-abandoned");
      assert.equal((await store.get(fresh.jobId))?.outcome?.reason, "claims-abandoned");
      assert.equal(await store.finish(next.lease, DONE), true);

      // The budget belongs to the commit: a new head starts a fresh one,
      // and another step at the old head has its own.
      await store.enqueue(job(T1, "run.fixer", { headSha: "bbb" }, "new-head"));
      assert.equal((await mustClaim(store)).job.payload["headSha"], "bbb");
    });

    it("does not count a claim whose holder answered, however it ended", async () => {
      const harness = await make({ maxAttempts: 100, maxAbandonedClaims: 1 });
      const { store } = harness;
      await store.enqueue(job(T1, "run.merge", { headSha: "aaa" }));
      for (let round = 0; round < 3; round += 1) {
        const failed = await mustClaim(store);
        assert.equal(await store.fail(failed.lease, { error: "x", retry: true }), true);
        const deferred = await mustClaim(store);
        assert.equal(
          await store.requeueBounded(deferred.lease, { availableAt: harness.now(), reason: "y" }),
          "requeued",
        );
      }
      const last = await mustClaim(store);
      assert.equal(await store.finish(last.lease, DONE), true);
      for (let round = 0; round < 3; round += 1) {
        await store.enqueue(job(T1, "run.merge", { headSha: "aaa" }));
        const again = await mustClaim(store);
        assert.equal(await store.supersede(again.lease.jobId, "head-moved"), true);
      }
      await store.enqueue(job(T1, "run.merge", { headSha: "aaa" }));
      assert.ok(await store.claim({ workerId: "w" }));
    });

    it("reports an empty queue when every runnable job is used up", async () => {
      const harness = await make({
        maxAttempts: 1,
        maxAbandonedClaims: 100,
        onExhausted: () => [],
      });
      const { store } = harness;
      await store.enqueue(job(T1, "run.fixer"));
      await store.enqueue(job(T2, "run.fixer"));
      await mustClaim(store, "host-a:1");
      await mustClaim(store, "host-a:2");
      await harness.age(400);
      await store.reap(300);
      assert.equal(await store.claim({ workerId: "w" }), null);
      const stats = await store.stats();
      assert.equal(stats.byState.failed, 2);
      assert.equal(stats.byState.queued, 0);
    });
  });

  describe(`${name}: claim`, () => {
    it("claims with a lease and spends an attempt", async () => {
      const { store } = await make();
      const queued = await store.enqueue(job(T1, "comment", {}, "c1"));
      const claimed = await mustClaim(store, "host-a:7");
      assert.equal(claimed.job.id, queued.jobId);
      assert.equal(claimed.job.state, "claimed");
      assert.equal(claimed.job.attempts, 1);
      assert.equal(claimed.job.claimedBy, "host-a:7");
      assert.equal(claimed.lease.jobId, queued.jobId);
      assert.equal(claimed.lease.workerId, "host-a:7");
      assert.equal(claimed.lease.attempt, 1);
      assert.ok(typeof claimed.lease.token === "string" && claimed.lease.token !== "");
      assert.ok(claimed.job.heartbeatAt instanceof Date);
      assert.equal(await store.claim({ workerId: "host-a:7" }), null);
    });

    it("never claims a second job of a thread that has a claimed job", async () => {
      const { store } = await make();
      await store.enqueue(job(T1, "comment", {}, "c1"));
      await store.enqueue(job(T1, "comment", {}, "c2"));
      await store.enqueue(job(T2, "comment", {}, "c3"));
      const first = await mustClaim(store);
      assert.equal(first.job.threadKey, T1);
      const second = await mustClaim(store);
      assert.equal(second.job.threadKey, T2);
      assert.equal(await store.claim({ workerId: "host-a:1" }), null);
      assert.equal(await store.finish(first.lease, DONE), true);
      const third = await mustClaim(store);
      assert.equal(third.job.threadKey, T1);
    });

    it("does not claim a job before it is available", async () => {
      const harness = await make();
      await harness.store.enqueueAt(
        job(T1, "reconcile.repo"),
        new Date(harness.now().getTime() + 60_000),
      );
      assert.equal(await harness.store.claim({ workerId: "w" }), null);
      await harness.age(61);
      assert.ok(await harness.store.claim({ workerId: "w" }));
    });

    it("filters by included and excluded kinds", async () => {
      const { store } = await make();
      await store.enqueue(job(T1, "run.fixer"));
      await store.enqueue(job(T2, "run.merge"));
      await store.enqueue(job(T3, "comment", {}, "c1"));
      assert.equal(await store.claim({ workerId: "w", includeKinds: [] }), null);
      const short = await store.claim({
        workerId: "w",
        includeKinds: ["run.fixer", "run.merge"],
        excludeKinds: ["run.fixer"],
      });
      assert.equal(short?.job.kind, "run.merge");
      const rest = await store.claim({ workerId: "w", excludeKinds: ["run.fixer"] });
      assert.equal(rest?.job.kind, "comment");
      assert.equal(await store.claim({ workerId: "w", excludeKinds: ["run.fixer"] }), null);
      assert.equal((await store.claim({ workerId: "w" }))?.job.kind, "run.fixer");
    });

    it("serves priority threads first and is first in, first out otherwise", async () => {
      const { store } = await make();
      await store.enqueue(job(T1, "comment", {}, "a"));
      await store.enqueue(job(T2, "comment", {}, "b"));
      await store.enqueue(job(T3, "comment", {}, "c"));
      const order: string[] = [];
      for (let i = 0; i < 3; i += 1) {
        const claimed = await store.claim({ workerId: "w", priorityThreads: [T3] });
        assert.ok(claimed);
        order.push(claimed.job.threadKey);
      }
      assert.deepEqual(order, [T3, T1, T2]);
    });
  });

  describe(`${name}: lease writes`, () => {
    it("heartbeats and records activity that only moves forward", async () => {
      const harness = await make();
      await harness.store.enqueue(job(T1, "run.fixer"));
      const { lease, job: claimed } = await mustClaim(harness.store);
      assert.equal(claimed.lastActivityAt, null);
      await harness.age(100);
      const at = new Date(harness.now().getTime() - 40_000);
      assert.equal(await harness.store.heartbeat(lease, at), true);
      assert.equal(await harness.store.heartbeat(lease, new Date(at.getTime() - 20_000)), true);
      assert.equal(await harness.store.heartbeat(lease), true);
      const stored = await harness.store.get(lease.jobId);
      assert.equal(stored?.lastActivityAt?.getTime(), at.getTime());
    });

    it("does not trust the caller's clock for activity: clamps it to claim time and now", async () => {
      const harness = await make();
      await harness.store.enqueue(job(T1, "run.fixer"));
      const { lease } = await mustClaim(harness.store);
      await harness.age(100);
      const before = harness.now().getTime();
      // A time before the claim counts as the claim time.
      assert.equal(await harness.store.heartbeat(lease, new Date(before - 3_600_000)), true);
      const early = await harness.store.get(lease.jobId);
      assert.ok(early?.claimedAt);
      assert.equal(early.lastActivityAt?.getTime(), early.claimedAt.getTime());
      // A time in the future counts as now, so a silent job cannot look alive.
      assert.equal(await harness.store.heartbeat(lease, new Date(before + 3_600_000)), true);
      const late = await harness.store.get(lease.jobId);
      const stamped = late?.lastActivityAt?.getTime() ?? Infinity;
      assert.ok(stamped >= before - 1_000 && stamped <= harness.now().getTime() + 1_000);
      await harness.age(1_000);
      const reaped = await harness.store.reapSilent(900, ["run.fixer"]);
      assert.deepEqual(reaped.requeued, [lease.jobId]);
    });

    it("stores the typed outcome and maps it to a terminal state", async () => {
      const { store } = await make();
      const cases = [
        { thread: T1, outcome: { kind: "done", summary: "merged" }, state: "done" },
        {
          thread: T2,
          outcome: { kind: "ignored", summary: "no consent", reason: "no-consent" },
          state: "done",
        },
        {
          thread: T3,
          outcome: {
            kind: "failed",
            summary: "gate blocked",
            reason: "blocked",
            blockers: [{ id: "checks-green", detail: "ci is red" }, { id: "consent" }],
          },
          state: "failed",
        },
      ] as const;
      for (const entry of cases) await store.enqueue(job(entry.thread, "run.merge"));
      for (const entry of cases) {
        const claimed = await mustClaim(store);
        assert.equal(claimed.job.threadKey, entry.thread);
        assert.equal(await store.finish(claimed.lease, entry.outcome), true);
        const stored = await store.get(claimed.lease.jobId);
        assert.equal(stored?.state, entry.state);
        assert.deepEqual(stored.outcome, entry.outcome);
        assert.ok(stored.finishedAt instanceof Date);
        assert.equal(stored.error, entry.state === "failed" ? entry.outcome.summary : null);
        assert.equal(await store.finish(claimed.lease, entry.outcome), false);
      }
    });

    it("enqueues follow-up jobs together with finish, and none when the lease is lost", async () => {
      const { store } = await make();
      await store.enqueue(job(T1, "run.internal-review"));
      const first = await mustClaim(store);
      assert.equal(
        await store.finish(first.lease, DONE, [
          job(T1, "run.fixer", { round: 1 }),
          job(T1, "run.merge"),
        ]),
        true,
      );
      const queued = await store.list({ states: ["queued"], threadKey: T1 });
      assert.deepEqual(queued.map((entry) => entry.kind).sort(), ["run.fixer", "run.merge"]);

      await store.enqueue(job(T2, "run.internal-review"));
      const second = await store.claim({ workerId: "w", includeKinds: ["run.internal-review"] });
      assert.ok(second);
      assert.equal(await store.supersede(second.lease.jobId, "head-moved"), true);
      assert.equal(await store.finish(second.lease, DONE, [job(T2, "run.fixer")]), false);
      assert.equal(
        await store.finishWithFollowUps(second.lease, DONE, [job(T2, "run.fixer")]),
        false,
      );
      assert.equal((await store.list({ threadKey: T2, kinds: ["run.fixer"] })).length, 0);
    });

    it("retries a failed attempt after the delay and keeps the attempt spent", async () => {
      const harness = await make();
      await harness.store.enqueue(job(T1, "run.merge"));
      const first = await mustClaim(harness.store);
      assert.equal(
        await harness.store.fail(first.lease, {
          error: "bad gateway",
          retry: true,
          delaySeconds: 45,
        }),
        true,
      );
      const waiting = await harness.store.get(first.lease.jobId);
      assert.equal(waiting?.state, "queued");
      assert.equal(waiting.attempts, 1);
      assert.equal(waiting.error, "bad gateway");
      assert.equal(await harness.store.claim({ workerId: "w" }), null);
      await harness.age(46);
      const second = await mustClaim(harness.store);
      assert.equal(second.job.id, first.job.id);
      assert.equal(second.job.attempts, 2);
      assert.equal(await harness.store.heartbeat(first.lease), false);
    });

    it("fails for good with a typed outcome", async () => {
      const { store } = await make();
      await store.enqueue(job(T1, "run.merge"));
      await store.enqueue(job(T2, "run.merge"));
      const first = await mustClaim(store);
      assert.equal(await store.fail(first.lease, { error: "exploded", retry: false }), true);
      const plain = await store.get(first.lease.jobId);
      assert.equal(plain?.state, "failed");
      assert.equal(plain.error, "exploded");
      assert.deepEqual(plain.outcome, { kind: "failed", summary: "exploded" });

      const second = await mustClaim(store);
      const outcome = { kind: "failed", summary: "budget", reason: "budget-exhausted" } as const;
      assert.equal(
        await store.fail(second.lease, { error: "over budget", retry: false, outcome }),
        true,
      );
      assert.deepEqual((await store.get(second.lease.jobId))?.outcome, outcome);
      assert.equal(await store.claim({ workerId: "w" }), null);
    });

    it("enqueues the notice job together with a terminal failure, and only then", async () => {
      const { store } = await make();
      assert.equal(store.transactionalFollowUps, true);
      const noticeFor = (thread: string): NewJob => job(thread, "comment", { notice: true }, "n");
      for (const thread of [T1, T2, T3]) await store.enqueue(job(thread, "run.fixer"));
      const failed = await mustClaim(store);
      const retried = await mustClaim(store);
      const lost = await mustClaim(store);
      await store.supersede(lost.lease.jobId, "head-moved");

      assert.equal(
        await store.fail(failed.lease, {
          error: "broken",
          retry: false,
          followUps: [noticeFor(T1)],
        }),
        true,
      );
      assert.equal(
        await store.fail(retried.lease, {
          error: "later",
          retry: true,
          followUps: [noticeFor(T2)],
        }),
        true,
      );
      assert.equal(
        await store.fail(lost.lease, { error: "late", retry: false, followUps: [noticeFor(T3)] }),
        false,
      );
      const notices = await store.list({ kinds: ["comment"] });
      assert.deepEqual(
        notices.map((entry) => [entry.threadKey, entry.state, entry.payload]),
        [[T1, "queued", { notice: true }]],
      );
      assert.equal((await store.get(failed.lease.jobId))?.state, "failed");
    });

    it("re-queues without spending the attempt, and stops after the bound", async () => {
      const harness = await make({ maxRequeues: 2 });
      const { store } = harness;
      await store.enqueue(job(T1, "run.fixer"));
      for (let round = 0; round < 2; round += 1) {
        const claimed = await mustClaim(store);
        assert.equal(claimed.job.attempts, 1);
        const availableAt = new Date(harness.now().getTime() + 1_800_000);
        assert.equal(
          await store.requeueBounded(claimed.lease, { availableAt, reason: "runners-paused" }),
          "requeued",
        );
        const parked = await store.get(claimed.lease.jobId);
        assert.equal(parked?.state, "queued");
        assert.equal(parked.attempts, 0);
        assert.equal(await store.claim({ workerId: "w" }), null);
        await harness.age(1_801);
      }
      const last = await mustClaim(store);
      assert.equal(
        await store.requeueWithoutAttempt(last.lease, {
          availableAt: harness.now(),
          reason: "runners-paused",
        }),
        "exhausted",
      );
      const stopped = await store.get(last.lease.jobId);
      assert.equal(stopped?.state, "failed");
      assert.equal(stopped.outcome?.kind, "failed");
      assert.equal(stopped.outcome.reason, "requeue-limit");
      assert.equal(
        await store.requeueBounded(last.lease, { availableAt: harness.now(), reason: "x" }),
        "lease-lost",
      );
    });

    it("ends a job as superseded when it cannot be re-queued over a queued twin", async () => {
      const harness = await make();
      const { store } = harness;
      for (const thread of [T1, T2]) await store.enqueue(job(thread, "run.fixer", { v: 1 }));
      const a = await mustClaim(store);
      const b = await mustClaim(store);
      for (const thread of [T1, T2]) await store.enqueue(job(thread, "run.fixer", { v: 2 }));

      assert.equal(await store.fail(a.lease, { error: "flaky", retry: true }), true);
      assert.equal(
        await store.requeueBounded(b.lease, { availableAt: harness.now(), reason: "rate-limited" }),
        "superseded",
      );
      for (const lease of [a.lease, b.lease]) {
        const ended = await store.get(lease.jobId);
        assert.equal(ended?.state, "done");
        assert.equal(ended.outcome?.kind, "superseded");
        assert.equal(ended.outcome.reason, "queued-twin");
      }
      const next = await mustClaim(store);
      assert.deepEqual(next.job.payload, { v: 2 });
    });
  });

  describe(`${name}: supersede and reap`, () => {
    it("supersedes a claimed job so its holder loses the lease", async () => {
      const { store } = await make();
      const queued = await store.enqueue(job(T1, "run.fixer"));
      assert.equal(await store.supersede(queued.jobId, "head-moved"), false);
      const claimed = await mustClaim(store);
      assert.equal(await store.supersede(claimed.lease.jobId, "head-moved"), true);
      assert.equal(await store.heartbeat(claimed.lease), false);
      assert.equal(await store.finish(claimed.lease, DONE), false);
      const ended = await store.get(claimed.lease.jobId);
      assert.equal(ended?.state, "done");
      assert.equal(ended.error, null);
      assert.deepEqual(ended.outcome, {
        kind: "superseded",
        summary: "superseded: head-moved",
        reason: "head-moved",
      });
      assert.equal(await store.supersede(claimed.lease.jobId, "again"), false);
      assert.equal(await store.supersede("not-a-number", "x"), false);
    });

    it("supersedes only the claim the caller saw when given a guard", async () => {
      const harness = await make();
      const { store } = harness;
      await store.enqueue(job(T1, "run.fixer"));
      const seen = await mustClaim(store, "host-a:1");
      await harness.age(400);
      await store.reap(300);
      const current = await mustClaim(store, "host-a:1");
      const id = current.lease.jobId;
      // A decision made on the earlier claim must not end the later one.
      assert.equal(await store.supersede(id, "stale", { token: seen.lease.token ?? "" }), false);
      assert.equal(await store.supersede(id, "stale", { attempt: seen.lease.attempt }), false);
      assert.equal(await store.supersede(id, "stale", { workerId: "host-b:1" }), false);
      assert.equal(await store.heartbeat(current.lease), true);
      assert.equal(
        await store.supersede(id, "head-moved", {
          token: current.lease.token ?? "",
          attempt: current.lease.attempt,
          workerId: "host-a:1",
        }),
        true,
      );
      assert.equal(await store.heartbeat(current.lease), false);
    });

    it("supersedes queued jobs of one thread, optionally only some kinds", async () => {
      const { store } = await make();
      await store.enqueue(job(T1, "run.fixer"));
      await store.enqueue(job(T1, "run.merge"));
      await store.enqueue(job(T1, "comment", {}, "c1"));
      await store.enqueue(job(T2, "run.merge"));
      assert.equal(await store.supersedeQueued(T1, "pr-closed", ["run.fixer", "run.merge"]), 2);
      assert.equal(await store.supersedeQueued(T1, "pr-closed"), 1);
      assert.equal(await store.supersedeQueued(T1, "pr-closed"), 0);
      const stats = await store.stats();
      assert.equal(stats.byState.queued, 1);
      assert.equal(stats.byState.done, 3);
      assert.equal(stats.byState.failed, 0);
      const ended = await store.list({ threadKey: T1 });
      assert.ok(ended.every((entry) => entry.outcome?.kind === "superseded"));
    });

    it("reaps only leases whose heartbeat is stale and keeps the attempt spent", async () => {
      const harness = await make();
      const { store } = harness;
      await store.enqueue(job(T1, "run.fixer"));
      await store.enqueue(job(T2, "run.fixer"));
      const stale = await mustClaim(store, "host-a:1");
      await harness.age(400);
      const fresh = await mustClaim(store, "host-a:2");
      assert.equal(await store.heartbeat(fresh.lease), true);

      const result = await store.reap(300);
      assert.deepEqual(result, { requeued: [stale.lease.jobId], superseded: [] });
      assert.deepEqual(await store.reap(300), { requeued: [], superseded: [] });
      const back = await store.get(stale.lease.jobId);
      assert.equal(back?.state, "queued");
      assert.equal(back.attempts, 1);
      assert.equal(back.claimedBy, null);
      assert.equal((await store.get(fresh.lease.jobId))?.state, "claimed");
    });

    it("fences out the old holder after its job was reaped and claimed again", async () => {
      const harness = await make();
      const { store } = harness;
      await store.enqueue(job(T1, "run.fixer"));
      const old = await mustClaim(store, "host-a:1");
      await harness.age(400);
      await store.reap(300);
      // The same worker id claims again: only the lease token tells the two leases apart.
      const current = await mustClaim(store, "host-a:1");
      assert.equal(current.job.id, old.job.id);
      assert.notEqual(current.lease.token, old.lease.token);

      assert.equal(await store.heartbeat(old.lease), false);
      assert.equal(await store.finish(old.lease, DONE, [job(T2, "run.merge")]), false);
      assert.equal(await store.fail(old.lease, { error: "late", retry: true }), false);
      assert.equal(await store.fail(old.lease, { error: "late", retry: false }), false);
      assert.equal(
        await store.requeueWithoutAttempt(old.lease, {
          availableAt: harness.now(),
          reason: "late",
        }),
        "lease-lost",
      );
      const row = await store.get(current.lease.jobId);
      assert.equal(row?.state, "claimed");
      assert.equal(row.error, "lease recovered: the holder stopped heartbeating");
      assert.equal((await store.list({ threadKey: T2 })).length, 0);
      assert.equal(await store.finish(current.lease, DONE), true);
    });

    it("does not let a refunded attempt bring an old lease back to life", async () => {
      const harness = await make();
      const { store } = harness;
      await store.enqueue(job(T1, "run.fixer"));
      const old = await mustClaim(store, "host-a:1");
      await store.requeueWithoutAttempt(old.lease, {
        availableAt: harness.now(),
        reason: "rate-limited",
      });
      const current = await mustClaim(store, "host-a:1");
      assert.equal(current.job.attempts, old.job.attempts);
      // Worker id and attempt number repeat; a store that fenced on those alone would accept this.
      assert.equal(current.lease.attempt, old.lease.attempt);
      assert.equal(current.lease.workerId, old.lease.workerId);
      assert.equal(await store.finish(old.lease, DONE), false);
      assert.equal(await store.heartbeat(old.lease), false);
      // A lease without a token is never honoured.
      const tokenless = {
        jobId: current.lease.jobId,
        workerId: current.lease.workerId,
        attempt: current.lease.attempt,
      };
      assert.equal(await store.heartbeat(tokenless), false);
      assert.equal(await store.finish(tokenless, DONE), false);
      assert.equal(await store.heartbeat(current.lease), true);
    });

    it("ends a reaped job as superseded when a queued twin holds its key", async () => {
      const harness = await make();
      const { store } = harness;
      await store.enqueue(job(T1, "run.fixer", { v: 1 }));
      const claimed = await mustClaim(store);
      const twin = await store.enqueue(job(T1, "run.fixer", { v: 2 }));
      await harness.age(400);
      assert.deepEqual(await store.reap(300), { requeued: [], superseded: [claimed.lease.jobId] });
      const ended = await store.get(claimed.lease.jobId);
      assert.equal(ended?.state, "done");
      assert.equal(ended.outcome?.reason, "queued-twin");
      assert.equal((await mustClaim(store)).job.id, twin.jobId);
    });

    it("reaps only this host's dead workers, by exact id and never by prefix", async () => {
      const { store } = await make();
      for (const thread of [T1, T2, T3]) await store.enqueue(job(thread, "run.fixer"));
      await store.enqueue(job("octo-org/widgets#4", "run.fixer"));
      const dead = await mustClaim(store, "web-1:100");
      const live = await mustClaim(store, "web-1:200");
      const other = await mustClaim(store, "web-2:100");
      // Shares a prefix with the dead worker's id, but is another host's worker.
      const lookalike = await mustClaim(store, "web-1:1000");
      assert.deepEqual(await store.reapDeadHolders([], []), { requeued: [], superseded: [] });
      const result = await store.reapDeadHolders(["web-1:100", "web-1:200"], ["web-1:200"]);
      assert.deepEqual(result, { requeued: [dead.lease.jobId], superseded: [] });
      assert.equal(await store.heartbeat(dead.lease), false);
      assert.equal(await store.heartbeat(live.lease), true);
      assert.equal(await store.heartbeat(other.lease), true);
      assert.equal(await store.heartbeat(lookalike.lease), true);
    });

    it("reaps on either test: a stale heartbeat, or work that went idle", async () => {
      const harness = await make();
      const { store } = harness;
      await store.enqueue(job(T1, "run.fixer"));
      await store.enqueue(job(T2, "run.fixer"));
      const hung = await mustClaim(store);
      const busy = await mustClaim(store);
      await harness.age(1_000);
      // Both workers still heartbeat; only one job's work reports activity.
      assert.equal(await store.heartbeat(hung.lease), true);
      assert.equal(await store.heartbeat(busy.lease, harness.now()), true);
      assert.deepEqual(await store.reap(300), { requeued: [], superseded: [] });
      assert.deepEqual(await store.reap(300, 900), {
        requeued: [hung.lease.jobId],
        superseded: [],
      });
      assert.equal(await store.heartbeat(busy.lease), true);
    });

    it("reaps a job whose work went silent even though its worker still heartbeats", async () => {
      const harness = await make();
      const { store } = harness;
      await store.enqueue(job(T1, "run.fixer"));
      await store.enqueue(job(T2, "run.internal-review"));
      await store.enqueue(job(T3, "run.merge"));
      const hung = await mustClaim(store);
      const busy = await mustClaim(store);
      const short = await mustClaim(store);
      await harness.age(1_000);
      assert.equal(await store.heartbeat(hung.lease), true);
      assert.equal(await store.heartbeat(busy.lease, harness.now()), true);
      assert.equal(await store.heartbeat(short.lease), true);

      assert.deepEqual(await store.reap(300), { requeued: [], superseded: [] });
      const result = await store.reapSilent(900, ["run.fixer", "run.internal-review"]);
      assert.deepEqual(result, { requeued: [hung.lease.jobId], superseded: [] });
      assert.equal(await store.heartbeat(hung.lease), false);
      assert.equal(await store.heartbeat(busy.lease), true);
      assert.equal(await store.heartbeat(short.lease), true);
    });
  });

  describe(`${name}: reads`, () => {
    it("reports counters, lists newest first and reads one job", async () => {
      const { store } = await make();
      const a = await store.enqueue(job(T1, "comment", {}, "a"));
      const b = await store.enqueue(job(T1, "comment", {}, "b"));
      const c = await store.enqueue(job(T2, "run.merge"));
      const claimed = await mustClaim(store);
      await store.finish(claimed.lease, DONE);

      const stats = await store.stats();
      assert.deepEqual(stats.byState, { queued: 2, claimed: 0, done: 1, failed: 0 });
      assert.deepEqual(stats.queuedByKind, { comment: 1, "run.merge": 1 });
      assert.ok(stats.oldestQueuedAt instanceof Date);

      assert.deepEqual(
        (await store.list()).map((entry) => entry.id),
        [c.jobId, b.jobId, a.jobId],
      );
      assert.deepEqual(
        (await store.list({ states: ["queued"], kinds: ["comment"], threadKey: T1 })).map(
          (entry) => entry.id,
        ),
        [b.jobId],
      );
      assert.equal((await store.list({ limit: 1 })).length, 1);
      assert.equal((await store.get(a.jobId))?.state, "done");
      assert.equal(await store.get("999999"), null);
      assert.equal(await store.get("nope"), null);
    });
  });
}

// The job queue against a real Postgres: the shared behavioural suite, then
// what only a real database can prove (concurrent claimers, replayed writes).
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import type { Db, Queryable, SqlParam } from "../../src/core/db.js";
import { withDbRetry } from "../../src/core/db.js";
import { PgEffectLedger } from "../../src/core/effects.js";
import { unfenced } from "../../src/core/ownershipFence.js";
import { PgJobStore } from "../../src/core/queue.js";
import type { PgJobStoreOptions } from "../../src/core/queue.js";
import { reapStaleLeasesTask } from "../../src/core/tick.js";
import type { JobKind, NewJob } from "../../src/core/types.js";
import { FakeClock } from "../fakes/clock.js";
import { MemoryLogger } from "../fakes/logger.js";
import { jobStoreConformance } from "./jobStoreConformance.js";
import { enqueueIfIdleSuite } from "./suites/enqueueIfIdle.suite.js";
import { jobStoreSuite } from "./suites/jobStore.suite.js";
import { stopNotice } from "./support/stopNotice.js";
import { openTestDb } from "./support/testDb.js";
import type { TestDb } from "./support/testDb.js";

/** A store whose stopped jobs get a notice job, as every composition must provide. */
function pgStore(db: Db, options: Partial<PgJobStoreOptions> = {}): PgJobStore {
  return new PgJobStore(db, {
    fence: unfenced("queue tests without an owner"),
    onExhausted: stopNotice,
    ...options,
  });
}

let testDb: TestDb;

before(async () => {
  testDb = await openTestDb();
});

after(async () => {
  await testDb.close();
});

async function reset(): Promise<void> {
  await testDb.db.query(
    "TRUNCATE job, delivery, retry_budget, effect, claim_turn RESTART IDENTITY",
  );
}

/** Shifts every stored time into the past, which is how these tests wait. */
async function age(seconds: number): Promise<void> {
  await testDb.db.query(
    `UPDATE job SET
       available_at = available_at - make_interval(secs => $1),
       claimed_at = claimed_at - make_interval(secs => $1),
       heartbeat_at = heartbeat_at - make_interval(secs => $1),
       last_activity_at = last_activity_at - make_interval(secs => $1),
       created_at = created_at - make_interval(secs => $1)`,
    [seconds],
  );
}

jobStoreSuite("PgJobStore", async (options) => {
  await reset();
  return { store: pgStore(testDb.db, options), now: () => new Date(), age };
});

enqueueIfIdleSuite("PgJobStore", async () => {
  await reset();
  const effects = new PgEffectLedger(testDb.db, { fence: unfenced("queue tests") });
  return { store: pgStore(testDb.db), effects };
});

// The contract suite every job store runs, the in-memory fake included.
jobStoreConformance("PgJobStore", async ({ mergers }) => {
  await reset();
  return {
    store: pgStore(testDb.db, { payloadMerge: mergers }),
    now: async () => {
      const result = await testDb.db.query<{ now: Date }>("SELECT now() AS now");
      return result.rows[0]?.now ?? new Date();
    },
    advance: (ms) => age(ms / 1000),
  };
});

function job(thread: number, kind: JobKind, discriminator: string): NewJob {
  const threadKey = `octo-org/widgets#${String(thread)}`;
  return { kind, threadKey, dedupeKey: `${threadKey}:${kind}:${discriminator}`, payload: {} };
}

/**
 * Runs `claimers` concurrent claim loops until the queue is empty and reports
 * how often two claimed jobs shared a thread, as seen by the claimers and as
 * seen by the database.
 */
async function drain(store: PgJobStore, claimers: number, total: number) {
  const active = new Set<string>();
  const finished: string[] = [];
  let overlaps = 0;
  let dbOverlaps = 0;

  const loop = async (workerId: string): Promise<void> => {
    let idle = 0;
    while (finished.length < total && idle < 200) {
      const claimed = await store.claim({ workerId });
      if (claimed === null) {
        idle += 1;
        await new Promise((resolve) => setTimeout(resolve, 2));
        continue;
      }
      idle = 0;
      const thread = claimed.job.threadKey;
      if (active.has(thread)) overlaps += 1;
      active.add(thread);
      const seen = await testDb.db.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM job WHERE state = 'claimed' AND thread_key = $1`,
        [thread],
      );
      if (seen.rows[0]?.n !== 1) dbOverlaps += 1;
      // Release the thread in memory before the row: another claimer can
      // only get this thread after finish commits.
      active.delete(thread);
      assert.equal(await store.finish(claimed.lease, { kind: "done", summary: "ok" }), true);
      finished.push(claimed.job.id);
    }
  };
  await Promise.all(
    Array.from({ length: claimers }, (_, index) => loop(`host-a:${String(index)}`)),
  );
  return { overlaps, dbOverlaps, finished };
}

describe("PgJobStore: concurrent claimers", () => {
  it("never has two claimed jobs in one thread with 10 claimers over 120 jobs", async () => {
    await reset();
    const store = pgStore(testDb.db);
    const jobs: NewJob[] = [];
    for (let thread = 1; thread <= 12; thread += 1) {
      for (let n = 0; n < 10; n += 1) jobs.push(job(thread, "comment", String(n)));
    }
    await Promise.all(jobs.map((entry) => store.enqueue(entry)));

    const result = await drain(store, 10, jobs.length);
    assert.equal(result.overlaps, 0);
    assert.equal(result.dbOverlaps, 0);
    assert.equal(result.finished.length, jobs.length);
    assert.equal(new Set(result.finished).size, jobs.length, "a job was claimed twice");
    const rows = await store.list({ limit: 1000 });
    assert.ok(rows.every((row) => row.state === "done" && row.attempts === 1));
  });

  it("runs one thread strictly one job at a time under 8 claimers", async () => {
    await reset();
    const store = pgStore(testDb.db);
    const jobs = Array.from({ length: 30 }, (_, n) => job(1, "comment", String(n)));
    for (const entry of jobs) await store.enqueue(entry);
    const result = await drain(store, 8, jobs.length);
    assert.equal(result.overlaps, 0);
    assert.equal(result.dbOverlaps, 0);
    assert.equal(new Set(result.finished).size, jobs.length);
  });

  it("is refused by the database itself when a second claimed row is forced into a thread", async () => {
    await reset();
    const store = pgStore(testDb.db);
    await store.enqueue(job(1, "comment", "a"));
    const queued = await store.enqueue(job(1, "comment", "b"));
    assert.ok(await store.claim({ workerId: "w" }));
    await assert.rejects(
      testDb.db.query(`UPDATE job SET state = 'claimed' WHERE id = $1::bigint`, [queued.jobId]),
      (err: unknown) => (err as { constraint?: string }).constraint === "job_claimed_thread_key",
    );
  });

  it("gives concurrent enqueues of one key a single queued row that keeps every field", async () => {
    await reset();
    const store = pgStore(testDb.db);
    const results = await Promise.all(
      Array.from({ length: 16 }, (_, n) =>
        store.enqueue({ ...job(1, "run.merge", "x"), payload: { [`k${String(n)}`]: n } }),
      ),
    );
    assert.equal(results.filter((entry) => entry.created).length, 1);
    const rows = await store.list();
    assert.equal(rows.length, 1);
    assert.equal(Object.keys(rows[0]?.payload ?? {}).length, 16);
  });
});

/**
 * A database whose connection "drops" after a matching statement was applied:
 * the statement runs, then the caller sees a connection reset. This is the
 * ambiguous failure a replay has to survive.
 */
function dropAfter(inner: Db, matches: (text: string) => boolean): Db {
  let armed = true;
  const lost = (): Error => Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
  const wrap = (target: Queryable): Queryable => ({
    query: async <R extends object>(text: string, params?: readonly SqlParam[]) => {
      const result = await target.query<R>(text, params);
      if (armed && matches(text)) {
        armed = false;
        throw lost();
      }
      return result;
    },
  });
  const outer = wrap(inner);
  return {
    query: <R extends object>(text: string, params?: readonly SqlParam[]) =>
      outer.query<R>(text, params),
    transaction: async (fn) => {
      const armedBefore = armed;
      const value = await inner.transaction((tx) => {
        const seen = { hit: false };
        return fn({
          query: async <R extends object>(text: string, params?: readonly SqlParam[]) => {
            if (armed && matches(text)) seen.hit = true;
            return tx.query<R>(text, params);
          },
        }).then((result) => {
          if (seen.hit) armed = false;
          return result;
        });
      });
      if (armedBefore && !armed) throw lost();
      return value;
    },
    retry: (safety, fn) =>
      withDbRetry(safety, fn, { attempts: 3, delayMs: 0, sleep: () => Promise.resolve() }),
    close: () => inner.close(),
  };
}

/**
 * A database that runs `hook` right after the first statement matching
 * `matches` is applied (for one inside a transaction: committed), before the
 * caller sees its result. The hook is where another worker gets its turn; a hook that
 * throws makes the statement's answer look lost.
 */
function afterQuery(inner: Db, matches: (text: string) => boolean, hook: () => Promise<void>): Db {
  let armed = true;
  return {
    query: async <R extends object>(text: string, params?: readonly SqlParam[]) => {
      const result = await inner.query<R>(text, params);
      if (armed && matches(text)) {
        armed = false;
        await hook();
      }
      return result;
    },
    transaction: async <T>(fn: (tx: Queryable) => Promise<T>) => {
      let hit = false;
      const value = await inner.transaction((tx) =>
        fn({
          query: <R extends object>(text: string, params?: readonly SqlParam[]) => {
            hit ||= matches(text);
            return tx.query<R>(text, params);
          },
        }),
      );
      if (armed && hit) {
        armed = false;
        await hook();
      }
      return value;
    },
    retry: (safety, fn) =>
      withDbRetry(safety, fn, { attempts: 3, delayMs: 0, sleep: () => Promise.resolve() }),
    close: () => Promise.resolve(),
  };
}

function connectionLost(): Promise<never> {
  return Promise.reject(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }));
}

describe("PgJobStore: reaping races a live holder", () => {
  it("keeps the lease of a holder that heartbeats between the reaper's read and its write", async () => {
    await reset();
    const plain = pgStore(testDb.db);
    await plain.enqueue(job(1, "run.fixer", "a"));
    await plain.enqueue(job(2, "run.fixer", "a"));
    const alive = await plain.claim({ workerId: "host-a:1" });
    const dead = await plain.claim({ workerId: "host-a:2" });
    assert.ok(alive && dead);
    await age(400);
    const reaper = pgStore(
      afterQuery(
        testDb.db,
        (text) => text.includes("SELECT id::text AS id, lease_token FROM job"),
        async () => {
          assert.equal(await plain.heartbeat(alive.lease), true);
        },
      ),
    );
    assert.deepEqual(await reaper.reap(300), { requeued: [dead.lease.jobId], superseded: [] });
    assert.equal((await plain.get(alive.lease.jobId))?.state, "claimed");
    assert.equal(await plain.heartbeat(alive.lease), true);
    assert.equal(await plain.finish(alive.lease, { kind: "done", summary: "ok" }), true);
  });

  it("ends waiting jobs of a kind that is gone, and leaves those of a newer version alone", async () => {
    await reset();
    await testDb.db.query(
      `INSERT INTO job (kind, dedupe_key, thread_key, state, claimed_by, lease_token, claimed_at, heartbeat_at)
       SELECT kind, name, name, state, worker, worker, now() - age, now() - age FROM (VALUES
         ('run.cleanup-workspace', 'waiting', 'queued', NULL, NULL::interval),
         ('run.cleanup-workspace', 'old worker died', 'claimed', 'host-a:1', interval '400 s'),
         ('run.cleanup-workspace', 'old worker runs', 'claimed', 'host-a:2', interval '1 s'),
         ('run.from-the-future', 'newer', 'queued', NULL, NULL),
         ('run.merge', 'ordinary', 'queued', NULL, NULL)) AS j(kind, name, state, worker, age)`,
    );
    const store = pgStore(testDb.db);
    const log = new MemoryLogger();
    const ctx = { log, clock: new FakeClock(), signal: new AbortController().signal };
    await reapStaleLeasesTask(store, 300).run(ctx);
    const { rows } = await testDb.db.query(
      `SELECT thread_key, state, outcome ->> 'reason' AS reason FROM job ORDER BY id`,
    );
    assert.deepEqual(rows, [
      { thread_key: "waiting", state: "failed", reason: "kind-retired" },
      { thread_key: "old worker died", state: "failed", reason: "kind-retired" },
      { thread_key: "old worker runs", state: "claimed", reason: null },
      { thread_key: "newer", state: "queued", reason: null },
      { thread_key: "ordinary", state: "queued", reason: null },
    ]);
    assert.deepEqual(
      log.events.map(({ name, fields }) => [name, fields["kind"]]),
      [
        ["job.retired", "run.cleanup-workspace"],
        ["job.retired", "run.cleanup-workspace"],
      ],
    );
    assert.equal((await store.reap(300)).retired, undefined, "ended once");
    assert.equal((await store.claim({ workerId: "host-b:1" }))?.job.kind, "run.merge");
    assert.equal(await store.claim({ workerId: "host-b:1" }), null);
  });

  it("keeps the lease of work that reports activity between the read and the write", async () => {
    await reset();
    const plain = pgStore(testDb.db);
    await plain.enqueue(job(1, "run.fixer", "a"));
    const claimed = await plain.claim({ workerId: "host-a:1" });
    assert.ok(claimed);
    await age(400);
    const reaper = pgStore(
      afterQuery(
        testDb.db,
        (text) => text.includes("SELECT id::text AS id, lease_token FROM job"),
        async () => {
          await plain.heartbeat(claimed.lease, new Date());
        },
      ),
    );
    assert.deepEqual(await reaper.reapSilent(300, ["run.fixer"]), { requeued: [], superseded: [] });
    assert.equal(await plain.heartbeat(claimed.lease), true);
  });
});

describe("PgJobStore: jobs that never finish", () => {
  it("leaves the job unfinished when its notice cannot be enqueued", async () => {
    await reset();
    const store = pgStore(testDb.db, {
      maxAttempts: 1,
      // An empty thread key is refused, which fails the transaction that stops the job.
      onExhausted: (stopped) => [
        { kind: "comment", threadKey: "", dedupeKey: `notice:${stopped.id}`, payload: {} },
      ],
    });
    const { jobId } = await store.enqueue(job(1, "run.fixer", "a"));
    assert.ok(await store.claim({ workerId: "host-a:1" }));
    await age(400);
    await store.reap(300);
    await assert.rejects(store.claim({ workerId: "host-a:1" }), /threadKey/);
    const row = await store.get(jobId);
    assert.notEqual(row?.state, "failed", "a stopped job without its notice must not exist");
    assert.equal(row?.outcome, null);
  });

  it("spends the step's budget in the claim itself and gives it back on an answer", async () => {
    await reset();
    const store = pgStore(testDb.db);
    await store.enqueue({
      kind: "run.fixer",
      threadKey: "octo-org/widgets#1",
      dedupeKey: "octo-org/widgets#1:run.fixer",
      payload: { headSha: "aaa" },
    });
    const used = async (): Promise<unknown> =>
      (
        await testDb.db.query<{ used: number }>(
          `SELECT used FROM retry_budget
           WHERE thread_key = 'octo-org/widgets#1' AND head = 'aaa' AND step = 'run.fixer'
             AND counter = 'claim'`,
        )
      ).rows[0]?.used;
    const first = await store.claim({ workerId: "host-a:1" });
    assert.ok(first);
    // Spent before any handler could run: a worker that dies now has still paid.
    assert.equal(await used(), 1);
    await age(400);
    await store.reap(300);
    assert.equal(await used(), 1);
    const second = await store.claim({ workerId: "host-a:1" });
    assert.ok(second);
    assert.equal(await used(), 2);
    assert.equal(await store.finish(second.lease, { kind: "done", summary: "ok" }), true);
    assert.equal(await used(), 1);
  });
});

describe("PgJobStore: a failure and its notice are one write", () => {
  it("commits the failed job and its notice job together", async () => {
    await reset();
    const store = pgStore(testDb.db);
    await store.enqueue(job(1, "run.fixer", "a"));
    const claimed = await store.claim({ workerId: "w" });
    assert.ok(claimed);
    assert.equal(
      await store.fail(claimed.lease, {
        error: "broken",
        retry: false,
        followUps: [job(1, "comment", "notice")],
      }),
      true,
    );
    // One transaction wrote both rows: they carry the same transaction id.
    const rows = await testDb.db.query<{ kind: string; state: string; tx: string }>(
      `SELECT kind, state, xmin::text AS tx FROM job ORDER BY id`,
    );
    assert.deepEqual(
      rows.rows.map((row) => [row.kind, row.state]),
      [
        ["run.fixer", "failed"],
        ["comment", "queued"],
      ],
    );
    assert.equal(rows.rows[0]?.tx, rows.rows[1]?.tx);
  });

  it("does not fail the job when its notice cannot be enqueued", async () => {
    await reset();
    const store = pgStore(testDb.db);
    await store.enqueue(job(1, "run.fixer", "a"));
    const claimed = await store.claim({ workerId: "w" });
    assert.ok(claimed);
    const unstorable = { ...job(1, "comment", "notice"), threadKey: "" };
    await assert.rejects(
      store.fail(claimed.lease, { error: "broken", retry: false, followUps: [unstorable] }),
      /threadKey/,
    );
    assert.equal((await store.get(claimed.lease.jobId))?.state, "claimed");
    assert.equal(await store.heartbeat(claimed.lease), true);
  });

  it("reports a failure whose answer was lost as applied, with one notice", async () => {
    await reset();
    const plain = pgStore(testDb.db);
    await plain.enqueue(job(1, "run.fixer", "a"));
    const claimed = await plain.claim({ workerId: "w" });
    assert.ok(claimed);
    const flaky = pgStore(dropAfter(testDb.db, (text) => text.includes("finished_at = now()")));
    assert.equal(
      await flaky.fail(claimed.lease, {
        error: "broken",
        retry: false,
        followUps: [job(1, "comment", "notice")],
      }),
      true,
    );
    assert.equal((await plain.list({ kinds: ["comment"] })).length, 1);
  });
});

describe("PgJobStore: a write whose answer was lost", () => {
  it("does not enqueue a second job when the first try landed and was claimed meanwhile", async () => {
    await reset();
    const plain = pgStore(testDb.db);
    const seen: { claimed: string | null } = { claimed: null };
    const flaky = pgStore(
      afterQuery(
        testDb.db,
        (text) => text.includes("INSERT INTO job"),
        async () => {
          // The row is committed; a worker takes it before the caller hears back.
          seen.claimed = (await plain.claim({ workerId: "host-a:1" }))?.job.id ?? null;
          await connectionLost();
        },
      ),
    );
    const result = await flaky.enqueue(job(1, "run.fixer", "a"));
    assert.ok(seen.claimed !== null);
    assert.deepEqual(result, { jobId: seen.claimed, created: true });
    assert.equal((await plain.list()).length, 1, "the work must not be queued a second time");
  });

  it("does not merge an enqueue twice when the answer to the merge was lost", async () => {
    await reset();
    const count = (payload: Record<string, unknown>): number =>
      typeof payload["merges"] === "number" ? payload["merges"] : 0;
    const options = {
      payloadMerge: {
        "run.merge": (queued: Record<string, unknown>) => ({ merges: count(queued) + 1 }),
      },
    };
    const plain = pgStore(testDb.db, options);
    const first = await plain.enqueue(job(1, "run.merge", "a"));
    const flaky = pgStore(
      dropAfter(testDb.db, (text) => text.includes("merge_ids =")),
      options,
    );
    const merged = await flaky.enqueue(job(1, "run.merge", "a"));
    assert.deepEqual(merged, { jobId: first.jobId, created: false });
    assert.deepEqual((await plain.get(first.jobId))?.payload, { merges: 1 });
  });

  it("ends a job deferred too often with one notice, also when the write is sent twice", async () => {
    await reset();
    const plain = pgStore(testDb.db, { maxRequeues: 0 });
    await plain.enqueue(job(1, "run.merge", "a"));
    const claimed = await plain.claim({ workerId: "w" });
    assert.ok(claimed);
    const flaky = pgStore(
      dropAfter(testDb.db, (text) => text.includes("finished_at = now()")),
      { maxRequeues: 0 },
    );
    assert.equal(
      await flaky.requeueBounded(claimed.lease, { availableAt: new Date(), reason: "paused" }),
      "exhausted",
    );
    assert.equal((await plain.get(claimed.lease.jobId))?.outcome?.reason, "requeue-limit");
    const notices = await plain.list({ kinds: ["run.notice"] });
    assert.deepEqual(
      notices.map((notice) => notice.payload),
      [{ stoppedJob: claimed.job.id, reason: "requeue-limit" }],
    );
  });

  it("ends a job deferred too often together with its notice, or not at all", async () => {
    await reset();
    const store = pgStore(testDb.db, {
      maxRequeues: 0,
      onExhausted: () => {
        throw new Error("the notice cannot be built");
      },
    });
    await store.enqueue(job(1, "run.merge", "a"));
    const claimed = await store.claim({ workerId: "w" });
    assert.ok(claimed);
    await assert.rejects(
      store.requeueBounded(claimed.lease, { availableAt: new Date(), reason: "paused" }),
    );
    assert.equal((await store.get(claimed.job.id))?.state, "claimed");
  });

  it("addresses the notice to the name the thread has when the job stops", async () => {
    await reset();
    const store = pgStore(testDb.db, { maxRequeues: 0 });
    await store.enqueue(job(1, "run.merge", "a"));
    const claimed = await store.claim({ workerId: "w" });
    assert.ok(claimed);
    await testDb.db.query("UPDATE job SET thread_key = 'octo-org/gadgets#1'");
    await store.requeueBounded(claimed.lease, { availableAt: new Date(), reason: "paused" });
    const [notice] = await store.list({ kinds: ["run.notice"] });
    assert.equal(notice?.threadKey, "octo-org/gadgets#1");
  });

  it("reports a replayed deferral by what it did: requeued, or superseded by a twin", async () => {
    await reset();
    const plain = pgStore(testDb.db);
    await plain.enqueue(job(1, "run.merge", "a"));
    const requeued = await plain.claim({ workerId: "w" });
    assert.ok(requeued);
    const lostRequeue = pgStore(
      dropAfter(testDb.db, (text) => text.includes("requeues = requeues + 1")),
    );
    const availableAt = new Date(Date.now() + 600_000);
    assert.equal(
      await lostRequeue.requeueBounded(requeued.lease, { availableAt, reason: "paused" }),
      "requeued",
    );
    const row = await plain.get(requeued.lease.jobId);
    assert.equal(row?.state, "queued");
    assert.equal(row.attempts, 0);

    await plain.enqueue(job(2, "run.merge", "a"));
    const twinned = await plain.claim({ workerId: "w" });
    assert.ok(twinned);
    await plain.enqueue(job(2, "run.merge", "a"));
    const lostEnd = pgStore(dropAfter(testDb.db, (text) => text.includes("finished_at = now()")));
    assert.equal(
      await lostEnd.requeueBounded(twinned.lease, { availableAt, reason: "paused" }),
      "superseded",
    );
    // A lease that was simply lost is still reported as lost on a replay.
    assert.equal(
      await lostEnd.requeueBounded(twinned.lease, { availableAt, reason: "paused" }),
      "lease-lost",
    );
  });

  it("finds the job its interrupted claim already took instead of claiming a second one", async () => {
    await reset();
    const flaky = pgStore(dropAfter(testDb.db, (text) => text.includes("WITH candidate")));
    await flaky.enqueue(job(1, "comment", "a"));
    await flaky.enqueue(job(2, "comment", "b"));
    const claimed = await flaky.claim({ workerId: "w" });
    assert.ok(claimed);
    assert.equal(claimed.job.attempts, 1);
    const stats = await flaky.stats();
    assert.equal(stats.byState.claimed, 1);
    assert.equal(stats.byState.queued, 1);
    assert.equal(await flaky.heartbeat(claimed.lease), true);
  });

  it("reports a finish that was applied as applied, with its follow-up queued once", async () => {
    await reset();
    const plain = pgStore(testDb.db);
    await plain.enqueue(job(1, "run.internal-review", "a"));
    const claimed = await plain.claim({ workerId: "w" });
    assert.ok(claimed);
    const flaky = pgStore(dropAfter(testDb.db, (text) => text.includes("finished_at = now()")));
    const done = await flaky.finish(claimed.lease, { kind: "done", summary: "ok" }, [
      job(1, "run.fixer", "a"),
    ]);
    assert.equal(done, true);
    assert.equal((await plain.get(claimed.lease.jobId))?.state, "done");
    assert.equal((await plain.list({ kinds: ["run.fixer"] })).length, 1);
  });

  it("reports a retry that was applied as applied", async () => {
    await reset();
    const plain = pgStore(testDb.db);
    await plain.enqueue(job(1, "run.merge", "a"));
    const claimed = await plain.claim({ workerId: "w" });
    assert.ok(claimed);
    const flaky = pgStore(dropAfter(testDb.db, (text) => text.includes("state = 'queued'")));
    assert.equal(
      await flaky.fail(claimed.lease, { error: "x", retry: true, delaySeconds: 5 }),
      true,
    );
    const row = await plain.get(claimed.lease.jobId);
    assert.equal(row?.state, "queued");
    assert.equal(row.attempts, 1);
  });

  it("still reports a lost lease as lost on a replay", async () => {
    await reset();
    const plain = pgStore(testDb.db);
    await plain.enqueue(job(1, "run.merge", "a"));
    const claimed = await plain.claim({ workerId: "w" });
    assert.ok(claimed);
    await plain.supersede(claimed.lease.jobId, "head-moved");
    const flaky = pgStore(dropAfter(testDb.db, (text) => text.includes("finished_at = now()")));
    assert.equal(await flaky.finish(claimed.lease, { kind: "done", summary: "ok" }), false);
    assert.equal((await plain.get(claimed.lease.jobId))?.outcome?.kind, "superseded");
  });

  it("hides rows of a kind this version does not know and never claims them", async () => {
    await reset();
    const store = pgStore(testDb.db);
    await testDb.db.query(
      `INSERT INTO job (kind, dedupe_key, thread_key) VALUES ('run.future', 'octo-org/widgets#9:run.future', 'octo-org/widgets#9')`,
    );
    assert.equal(await store.claim({ workerId: "w" }), null);
    assert.deepEqual(await store.list(), []);
    assert.equal((await store.stats()).byState.queued, 1);
  });
});

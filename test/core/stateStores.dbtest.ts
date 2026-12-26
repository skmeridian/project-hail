// Thread, effect, wait, runtime configuration and retry budget stores against
// a real Postgres: the shared suites, then what only a database can prove.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import { PgEffectLedger } from "../../src/core/effects.js";
import { PgHoldStore } from "../../src/core/holds.js";
import { unfenced } from "../../src/core/ownershipFence.js";
import { PgJobStore } from "../../src/core/queue.js";
import { PgRetryBudgetStore } from "../../src/core/retryBudgetStore.js";
import { PgRuntimeConfigStore } from "../../src/core/runtimeConfig.js";
import { PgThreadStore } from "../../src/core/threads.js";
import { PgWaitStore } from "../../src/core/waits.js";
import { effectLedgerSuite } from "./suites/effectLedger.suite.js";
import { holdStoreSuite } from "./suites/holdStore.suite.js";
import {
  retryBudgetSuite,
  runtimeConfigSuite,
  threadStoreSuite,
} from "./suites/stateStores.suite.js";
import { waitStoreSuite } from "./suites/waitStore.suite.js";
import { stopNotice } from "./support/stopNotice.js";
import { loseAnswerOnce } from "./support/flakyDb.js";
import { openTestDb } from "./support/testDb.js";
import type { TestDb } from "./support/testDb.js";

const STALE_SECONDS = 900;
const WAIT_EXPIRY_SECONDS = 3_600;

/** These suites are about the stores' own rules; `storeFence.dbtest.ts` is about the fence. */
const fence = unfenced("store tests without an owner");

let testDb: TestDb;

before(async () => {
  testDb = await openTestDb();
});

after(async () => {
  await testDb.close();
});

async function reset(): Promise<void> {
  await testDb.db.query(
    `TRUNCATE job, delivery, thread, effect, thread_wait, runtime_config, runtime_config_audit,
              retry_budget, hold RESTART IDENTITY`,
  );
}

threadStoreSuite("PgThreadStore", async () => {
  await reset();
  return new PgThreadStore(testDb.db, { fence });
});

runtimeConfigSuite("PgRuntimeConfigStore", async () => {
  await reset();
  return new PgRuntimeConfigStore(testDb.db);
});

retryBudgetSuite("PgRetryBudgetStore", async () => {
  await reset();
  return new PgRetryBudgetStore(testDb.db, { fence });
});

effectLedgerSuite(
  "PgEffectLedger",
  async () => {
    await reset();
    return {
      ledger: new PgEffectLedger(testDb.db, { fence, staleReservationSeconds: STALE_SECONDS }),
      jobs: new PgJobStore(testDb.db, { fence, onExhausted: stopNotice }),
      age: async (seconds: number) => {
        await testDb.db.query(
          `UPDATE effect SET updated_at = updated_at - make_interval(secs => $1),
                             created_at = created_at - make_interval(secs => $1)`,
          [seconds],
        );
      },
    };
  },
  STALE_SECONDS,
);

waitStoreSuite(
  "PgWaitStore",
  async () => {
    await reset();
    return {
      waits: new PgWaitStore(testDb.db, { fence, defaultExpirySeconds: WAIT_EXPIRY_SECONDS }),
      jobs: new PgJobStore(testDb.db, { fence, onExhausted: stopNotice }),
      now: () => new Date(),
    };
  },
  WAIT_EXPIRY_SECONDS,
);

holdStoreSuite("PgHoldStore", async () => {
  await reset();
  return new PgHoldStore(testDb.db, { fence });
});

describe("PgRetryBudgetStore: reset", () => {
  it("resets one thread at one head and nothing else", async () => {
    await reset();
    const store = new PgRetryBudgetStore(testDb.db, { fence });
    const scope = { threadKey: "octo-org/widgets#1", head: "aaa", step: "run.fixer" };
    await store.spend(scope, "attempt");
    await store.spend(scope, "not-now");
    await store.spend({ ...scope, step: "run.merge" }, "attempt");
    await store.spend({ ...scope, head: "bbb" }, "attempt");
    await store.spend({ ...scope, threadKey: "octo-org/widgets#2" }, "attempt");
    assert.equal(await store.reset(scope.threadKey, "aaa"), 3);
    assert.equal(await store.reset(scope.threadKey, "aaa"), 0);
    assert.equal(await store.read(scope, "attempt"), 0);
    assert.equal(await store.read({ ...scope, head: "bbb" }, "attempt"), 1);
    assert.equal(await store.read({ ...scope, threadKey: "octo-org/widgets#2" }, "attempt"), 1);
  });
});

describe("PgHoldStore: stored text", () => {
  it("bounds the reason it stores", async () => {
    await reset();
    const holds = new PgHoldStore(testDb.db, { fence });
    const placed = await holds.place("octo-org/widgets#1", "h1", "x".repeat(5_000), {
      id: "1001",
      login: "alice",
    });
    assert.ok(placed.reason.length <= 1_000);
  });
});

describe("PgThreadStore: a cycle write whose answer was lost", () => {
  const key = "octo-org/widgets#1";

  it("reports the round it began, not 'not applied'", async () => {
    await reset();
    const plain = new PgThreadStore(testDb.db, { fence });
    await plain.ensure(key, "octo-org/widgets", 1);
    const flaky = new PgThreadStore(
      loseAnswerOnce(testDb.db, (text) => text.includes("cycle + 1")),
      { fence },
    );
    assert.equal(await flaky.beginCycle(key, 0), 1);
    assert.equal((await plain.get(key))?.cycle, 1);
  });

  it("reports a round it handed back as handed back", async () => {
    await reset();
    const plain = new PgThreadStore(testDb.db, { fence });
    await plain.ensure(key, "octo-org/widgets", 1);
    await plain.beginCycle(key, 0);
    const flaky = new PgThreadStore(
      loseAnswerOnce(testDb.db, (text) => text.includes("cycle - 1")),
      { fence },
    );
    assert.equal(await flaky.handBackCycle(key, 1), true);
    assert.equal((await plain.get(key))?.cycle, 0);
  });

  it("does not claim a round another caller began", async () => {
    await reset();
    const plain = new PgThreadStore(testDb.db, { fence });
    await plain.ensure(key, "octo-org/widgets", 1);
    // The other caller wins first; this caller's write matches nothing and
    // its answer is then lost, so it replays and must still say "not applied".
    assert.equal(await plain.beginCycle(key, 0), 1);
    const flaky = new PgThreadStore(
      loseAnswerOnce(testDb.db, (text) => text.includes("cycle + 1")),
      { fence },
    );
    assert.equal(await flaky.beginCycle(key, 0), null);
    assert.equal((await plain.get(key))?.cycle, 1);
  });
});

describe("PgThreadStore: a renamed repository", () => {
  it("moves the thread's waits, holds, effects, budgets and jobs with it", async () => {
    await reset();
    const threads = new PgThreadStore(testDb.db, { fence });
    const waits = new PgWaitStore(testDb.db, { fence });
    const holds = new PgHoldStore(testDb.db, { fence });
    const jobs = new PgJobStore(testDb.db, { fence, onExhausted: stopNotice });
    const budget = new PgRetryBudgetStore(testDb.db, { fence });
    const oldKey = "octo-org/widgets#7";
    const newKey = "octo-org/gizmos#7";
    await threads.ensure(oldKey, "octo-org/widgets", 7, "repo-42");
    await waits.wait(oldKey, "aaa", "checks-pending", ["checks"], undefined, {
      onExpiry: "notice",
    });
    await holds.place(oldKey, "h1", "freeze", { id: "1001", login: "alice" });
    await budget.spend({ threadKey: oldKey, head: "aaa", step: "run.fixer" }, "attempt");
    await testDb.db.query(
      `INSERT INTO effect (thread_key, kind, key, state) VALUES ($1, 'comment', 'k1', 'confirmed')`,
      [oldKey],
    );
    const running = { kind: "run.fixer", threadKey: oldKey, payload: {} } as const;
    await jobs.enqueue({ ...running, dedupeKey: `${oldKey}:run.fixer` });
    const claimed = await jobs.claim({ workerId: "w" });
    assert.ok(claimed);
    await jobs.enqueue({ ...running, kind: "run.merge", dedupeKey: `${oldKey}:run.merge` });

    await threads.ensure(newKey, "octo-org/gizmos", 7, "repo-42");

    assert.equal((await waits.list(newKey)).length, 1);
    assert.equal((await holds.active(newKey)).length, 1, "a rename must not lift a hold");
    assert.deepEqual(await holds.active(oldKey), []);
    assert.equal(
      await budget.read({ threadKey: newKey, head: "aaa", step: "run.fixer" }, "attempt"),
      1,
    );
    const effects = await testDb.db.query(`SELECT 1 FROM effect WHERE thread_key = $1`, [newKey]);
    assert.equal(effects.rowCount, 1);
    assert.deepEqual(
      (await jobs.list({ threadKey: newKey })).map((entry) => [entry.kind, entry.state]),
      [
        ["run.merge", "queued"],
        ["run.fixer", "queued"],
      ],
    );
    // The job that was running decided under the old key: it runs again under the new one.
    assert.equal(await jobs.finish(claimed.lease, { kind: "done", summary: "ok" }), false);
  });

  it("creates one thread when several workers first see a pull request at once", async () => {
    await reset();
    const threads = new PgThreadStore(testDb.db, { fence });
    const seen = await Promise.all(
      Array.from({ length: 8 }, (_, n) =>
        threads.ensure(`octo-org/name-${String(n % 2)}#7`, "octo-org/widgets", 7, "repo-42"),
      ),
    );
    assert.equal((await threads.list()).length, 1);
    assert.ok(seen.every((thread) => thread.repoId === "repo-42"));
  });
});

describe("PgWaitStore: atomic hand-over", () => {
  it("keeps the wait when its follow-up cannot be enqueued", async () => {
    await reset();
    const waits = new PgWaitStore(testDb.db, { fence });
    // An empty thread key is refused by the queue, which fails the enqueue
    // inside the transaction that removed the wait.
    await waits.wait("", "aaa", "checks-pending", ["checks"], new Date(Date.now() - 1_000), {
      followUp: { kind: "run.merge", payload: {} },
    });
    await assert.rejects(waits.resume("", "checks", "aaa"), /threadKey/);
    await assert.rejects(waits.takeExpired(new Date(), 10), /threadKey/);
    assert.equal((await waits.list("")).length, 1, "the wait must survive a failed hand-over");
  });

  it("keeps an expired notice wait when its notice job cannot be enqueued", async () => {
    await reset();
    const waits = new PgWaitStore(testDb.db, {
      fence,
      expiryNotice: (wait) => ({
        kind: "run.notice",
        threadKey: "",
        dedupeKey: `notice:${wait.reason}`,
        payload: {},
      }),
    });
    const key = "octo-org/widgets#1";
    await waits.wait(key, "aaa", "human-ruling", ["ruling"], new Date(Date.now() - 1_000), {
      onExpiry: "notice",
    });
    await assert.rejects(waits.takeExpired(new Date(), 10), /threadKey/);
    assert.equal(
      (await waits.list(key)).length,
      1,
      "no wait, no job and no notice must not happen",
    );
  });

  it("ends a stored wait that names no follow-up in a notice", async () => {
    await reset();
    // As an earlier version could write it: wait() refuses this now.
    await testDb.db.query(
      `INSERT INTO thread_wait (thread_key, head, reason, resume_on, expires_at, on_expiry)
       VALUES ('octo-org/widgets#1', 'aaa', 'checks-pending', '{checks}', now() - interval '1 minute', 'resume')`,
    );
    assert.equal(
      (await new PgWaitStore(testDb.db, { fence }).takeExpired(new Date(), 10)).length,
      1,
    );
    const jobs = await new PgJobStore(testDb.db, { fence, onExhausted: stopNotice }).list();
    assert.deepEqual(
      jobs.map((job) => [job.kind, job.payload["reason"]]),
      [["run.notice", "checks-pending"]],
    );
  });

  it("hands expired waits to exactly one of several concurrent sweepers", async () => {
    await reset();
    const waits = new PgWaitStore(testDb.db, { fence });
    const jobs = new PgJobStore(testDb.db, { fence, onExhausted: stopNotice });
    const past = new Date(Date.now() - 1_000);
    for (let n = 1; n <= 20; n += 1) {
      await waits.wait(`octo-org/widgets#${String(n)}`, "aaa", "checks-pending", ["checks"], past, {
        followUp: { kind: "run.merge", payload: {} },
      });
    }
    const sweeps = await Promise.all(
      Array.from({ length: 5 }, () => waits.takeExpired(new Date(), 20)),
    );
    const taken = sweeps.flat().map((wait) => wait.threadKey);
    assert.equal(taken.length, 20);
    assert.equal(new Set(taken).size, 20);
    assert.equal((await jobs.stats()).byState.queued, 20);
  });
});

describe("PgRuntimeConfigStore: concurrent writers", () => {
  it("chains the audit trail of one key without gaps", async () => {
    await reset();
    const store = new PgRuntimeConfigStore(testDb.db);
    await Promise.all(
      Array.from({ length: 10 }, (_, n) => store.set("worker.cap", n, `op-${String(n)}`)),
    );
    const trail = (await store.audit("worker.cap")).reverse();
    assert.equal(trail.length, 10);
    assert.equal(trail[0]?.oldValue, null);
    for (let i = 1; i < trail.length; i += 1) {
      assert.deepEqual(trail[i]?.oldValue, trail[i - 1]?.newValue);
    }
    assert.deepEqual(await store.get("worker.cap"), trail.at(-1)?.newValue);
  });
});

it("PgEffectLedger: of a mark and a taking back at the same moment, exactly one wins", async () => {
  const [thread, kind] = ["octo-org/widgets#1", "merge"];
  const jobs = new PgJobStore(testDb.db, { fence, onExhausted: stopNotice });
  const ledger = new PgEffectLedger(testDb.db, { fence });
  for (const markFirst of [true, false]) {
    await reset();
    const dedupeKey = `${thread}:run.merge`;
    await jobs.enqueue({ kind: "run.merge", threadKey: thread, dedupeKey, payload: {} });
    const lease = (await jobs.claim({ workerId: "host-a:1" }))?.lease;
    assert.ok(lease !== undefined);
    await ledger.reserve(thread, kind, "k");
    await ledger.markAttempted(thread, kind, "k", lease, true);
    const steps = [
      () => ledger.markLeaving(thread, kind, "k", lease),
      () => ledger.takeBackNeverLeft(thread, kind, "k", lease),
    ];
    const waiting = async (count: number) => {
      const until = Date.now() + 30_000;
      for (;;) {
        const { rows } = await testDb.db.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM pg_stat_activity
           WHERE datname = current_database() AND wait_event_type = 'Lock'`,
        );
        if ((rows[0]?.n ?? 0) >= count) return;
        assert.ok(Date.now() < until, `${String(count)} calls wait for the row`);
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    };
    // Both wait for the row on connections of their own, in either order, and go when it is free.
    const running = await testDb.db.transaction(async (tx) => {
      await tx.query("SELECT 1 FROM effect FOR UPDATE");
      const started: Promise<boolean>[] = [];
      for (const step of markFirst ? steps : steps.toReversed()) {
        started.push(step());
        await waiting(started.length);
      }
      return { started };
    });
    const won = await Promise.all(running.started);
    assert.deepEqual([...won].sort(), [false, true]);
    const [marked] = markFirst ? won : won.toReversed();
    assert.equal((await ledger.get(thread, kind, "k")) !== null, marked, "the row says who won");
  }
});

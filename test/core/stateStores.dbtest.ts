// Thread, effect, wait, runtime configuration and retry budget stores against
// a real Postgres: the shared suites, then what only a database can prove.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import { PgEffectLedger } from "../../src/core/effects.js";
import { PgJobStore } from "../../src/core/queue.js";
import { PgRetryBudgetStore } from "../../src/core/retryBudgetStore.js";
import { PgRuntimeConfigStore } from "../../src/core/runtimeConfig.js";
import { PgThreadStore } from "../../src/core/threads.js";
import { PgWaitStore } from "../../src/core/waits.js";
import { effectLedgerSuite } from "./suites/effectLedger.suite.js";
import {
  retryBudgetSuite,
  runtimeConfigSuite,
  threadStoreSuite,
} from "./suites/stateStores.suite.js";
import { waitStoreSuite } from "./suites/waitStore.suite.js";
import { openTestDb } from "./support/testDb.js";
import type { TestDb } from "./support/testDb.js";

const STALE_SECONDS = 900;
const WAIT_EXPIRY_SECONDS = 3_600;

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
              retry_budget RESTART IDENTITY`,
  );
}

threadStoreSuite("PgThreadStore", async () => {
  await reset();
  return new PgThreadStore(testDb.db);
});

runtimeConfigSuite("PgRuntimeConfigStore", async () => {
  await reset();
  return new PgRuntimeConfigStore(testDb.db);
});

retryBudgetSuite("PgRetryBudgetStore", async () => {
  await reset();
  return new PgRetryBudgetStore(testDb.db);
});

effectLedgerSuite(
  "PgEffectLedger",
  async () => {
    await reset();
    return {
      ledger: new PgEffectLedger(testDb.db, { staleReservationSeconds: STALE_SECONDS }),
      jobs: new PgJobStore(testDb.db),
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
      waits: new PgWaitStore(testDb.db, { defaultExpirySeconds: WAIT_EXPIRY_SECONDS }),
      jobs: new PgJobStore(testDb.db),
      now: () => new Date(),
    };
  },
  WAIT_EXPIRY_SECONDS,
);

describe("PgWaitStore: atomic hand-over", () => {
  it("keeps the wait when its follow-up cannot be enqueued", async () => {
    await reset();
    const waits = new PgWaitStore(testDb.db);
    // An empty thread key is refused by the queue, which fails the enqueue
    // inside the transaction that removed the wait.
    await waits.wait("", "aaa", "checks-pending", ["checks"], new Date(Date.now() - 1_000), {
      followUp: { kind: "run.merge", payload: {} },
    });
    await assert.rejects(waits.resume("", "checks"), /threadKey/);
    await assert.rejects(waits.takeExpired(new Date(), 10), /threadKey/);
    assert.equal((await waits.list("")).length, 1, "the wait must survive a failed hand-over");
  });

  it("hands expired waits to exactly one of several concurrent sweepers", async () => {
    await reset();
    const waits = new PgWaitStore(testDb.db);
    const jobs = new PgJobStore(testDb.db);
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

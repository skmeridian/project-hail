// A repository changes hands while a job runs: the worker over the real queue,
// retry budget and ownership table, all behind one DecisionFence.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import { DecisionFence } from "../../src/core/decisionFence.js";
import { createHandlerRegistry } from "../../src/core/handlers.js";
import { runJob } from "../../src/core/jobRunner.js";
import type { JobRunResult } from "../../src/core/jobRunner.js";
import { unfenced } from "../../src/core/ownershipFence.js";
import { createRepoOwnershipStore } from "../../src/core/ownershipPg.js";
import { PgJobStore } from "../../src/core/queue.js";
import { PgRetryBudgetStore } from "../../src/core/retryBudgetStore.js";
import { TransientError } from "../../src/core/types.js";
import type { Handler, NewJob } from "../../src/core/types.js";
import { FakeClock } from "../fakes/clock.js";
import { MemoryLogger } from "../fakes/logger.js";
import { stopNotice } from "./support/stopNotice.js";
import { openTestDb } from "./support/testDb.js";
import type { TestDb } from "./support/testDb.js";

const REPO = "https://forge.example#id:101";
const KEY = "octo-org/widgets#1";
const HEAD = "a1b2c3d";
const REVIEW: NewJob = {
  kind: "run.internal-review",
  threadKey: KEY,
  dedupeKey: `${KEY}:review`,
  payload: { headSha: HEAD },
};
const FIX: NewJob = { ...REVIEW, kind: "run.fixer", dedupeKey: `${KEY}:fix` };

let testDb: TestDb;

before(async () => {
  testDb = await openTestDb();
});
after(async () => {
  await testDb.close();
});
beforeEach(async () => {
  await testDb.db.query("TRUNCATE job, retry_budget, repo_ownership RESTART IDENTITY");
});

const ownership = () =>
  createRepoOwnershipStore(
    { query: async (text, values) => testDb.db.query(text, values as string[]) },
    "process-1",
  );

async function take(instanceId: string): Promise<void> {
  await testDb.db.query(
    `UPDATE repo_ownership SET expires_at = claimed_at + interval '1 microsecond'`,
  );
  assert.ok((await ownership().claim(REPO, instanceId, 600_000)).held);
}

/** One Hail instance that claims the next job and runs it with `handler`. */
async function work(instanceId: string, handler: Handler): Promise<[JobRunResult, string[]]> {
  const decisions = new DecisionFence();
  const store = new PgJobStore(testDb.db, { fence: decisions.check, onExhausted: stopNotice });
  const registry = createHandlerRegistry();
  registry.register("run.internal-review", handler);
  // The queue goes by the database's clock, so a handed-back job is made due here.
  await testDb.db.query(`UPDATE job SET available_at = now() WHERE state = 'queued'`);
  const claimed = await store.claim({ workerId: instanceId });
  assert.ok(claimed);
  const log = new MemoryLogger();
  const result = await runJob(
    {
      store,
      registry,
      decisions,
      clock: new FakeClock(),
      log,
      retryBudget: new PgRetryBudgetStore(testDb.db, { fence: decisions.check }),
      headReader: { headOf: () => Promise.resolve(HEAD) },
      preflight: async ({ job }) => {
        const owner = await ownership().owner(REPO);
        if (owner?.instanceId === instanceId) decisions.bind(owner, (key) => key === job.threadKey);
        return null;
      },
    },
    claimed,
  );
  return [result, log.names()];
}

const jobs = async (): Promise<string[]> => {
  const found = await testDb.db.query<{ line: string }>(
    `SELECT kind || ' ' || state AS line FROM job ORDER BY id`,
  );
  return found.rows.map((row) => row.line);
};

const enqueue = () =>
  new PgJobStore(testDb.db, {
    fence: unfenced("seeds a takeover test"),
    onExhausted: stopNotice,
  }).enqueue(REVIEW);

const spent = async (): Promise<number> => {
  const found = await testDb.db.query(`SELECT 1 FROM retry_budget WHERE counter = 'attempt'`);
  return found.rowCount;
};

const plansFix: Handler = () =>
  Promise.resolve({ kind: "done", summary: "findings posted", followUps: [FIX] });

describe("a repository that changes hands while a job runs", () => {
  it("plans the next step when it does not", async () => {
    await take("hail-a");
    await enqueue();
    assert.equal((await work("hail-a", plansFix))[0], "done");
    assert.deepEqual(await jobs(), ["run.internal-review done", "run.fixer queued"]);
  });

  it("does not store the old owner's next step; the new owner runs the job and plans its own", async () => {
    await take("hail-a");
    await enqueue();
    const [result, events] = await work("hail-a", async (ctx) => {
      await take("hail-b");
      return plansFix(ctx);
    });
    assert.equal(result, "requeued");
    assert.ok(events.includes("job.handed-back"));
    assert.deepEqual(await jobs(), ["run.internal-review queued"]);
    assert.equal((await work("hail-b", plansFix))[0], "done");
    assert.deepEqual(await jobs(), ["run.internal-review done", "run.fixer queued"]);
  });

  it("hands a failure back too, so its notice comes from the instance that owns the repository", async () => {
    await take("hail-a");
    await enqueue();
    const [result] = await work("hail-a", async () => {
      await take("hail-b");
      return { kind: "failed", summary: "no", reason: "broken" };
    });
    assert.equal(result, "requeued");
    assert.deepEqual(await jobs(), ["run.internal-review queued"]);
  });

  it("still ends a job that plans nothing", async () => {
    await take("hail-a");
    await enqueue();
    const [result] = await work("hail-a", async () => {
      await take("hail-b");
      return { kind: "ignored", summary: "nothing to do" };
    });
    assert.equal(result, "ignored");
    assert.deepEqual(await jobs(), ["run.internal-review done"]);
  });

  it("spends no retry for a decision made before the repository was lost and taken back", async () => {
    await take("hail-a");
    await enqueue();
    const fails: Handler = () => Promise.reject(new TransientError("flaky"));
    const [result, events] = await work("hail-a", async (ctx) => {
      await take("hail-b");
      await take("hail-a");
      return fails(ctx);
    });
    assert.equal(result, "retry", "the job itself still goes back to the queue");
    assert.ok(events.includes("job.retry-budget.refused"));
    assert.equal(await spent(), 0);
    // The second attempt of an agent step is its last; it runs under the new lease and is counted.
    assert.equal((await work("hail-a", fails))[0], "failed");
    assert.equal(await spent(), 1);
  });
});

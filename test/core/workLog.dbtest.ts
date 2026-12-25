// The log of running time against a real Postgres: a trigger fills it, so
// every way a claim can end has to be tried.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import type { SqlParam } from "../../src/core/db.js";
import { unfenced } from "../../src/core/ownershipFence.js";
import { PgJobStore } from "../../src/core/queue.js";
import { DEFAULT_RETENTION_DAYS, retentionRules, runRetention } from "../../src/core/retention.js";
import { PgThreadStore } from "../../src/core/threads.js";
import type { ClaimedJob } from "../../src/core/types.js";
import { PgWorkLog } from "../../src/core/workLog.js";
import { stopNotice } from "./support/stopNotice.js";
import { openTestDb } from "./support/testDb.js";
import type { TestDb } from "./support/testDb.js";

const KEY = "octo-org/widgets#7";
const KIND = "run.internal-review";
const MINUTE = 60_000;

let testDb: TestDb;
let jobs: PgJobStore;
let log: PgWorkLog;

/** The janitor's readers take the driver's looser query signature. */
const driver = {
  query: (text: string, values?: unknown[]) => testDb.db.query(text, values as SqlParam[]),
};

before(async () => {
  testDb = await openTestDb();
  jobs = new PgJobStore(testDb.db, {
    onExhausted: stopNotice,
    fence: unfenced("work log tests"),
  });
  log = new PgWorkLog(testDb.db);
});
after(() => testDb.close());
beforeEach(() => testDb.db.query(`TRUNCATE thread, job, work_log, retry_budget`));

/** Claims a job that was queued two hours ago, and lets it run for some minutes. */
async function run(minutes: number, lastHeartbeat = 0): Promise<ClaimedJob> {
  await jobs.enqueue({ kind: KIND, threadKey: KEY, dedupeKey: `${KEY}:${KIND}`, payload: {} });
  await testDb.db.query(
    `UPDATE job SET created_at = now() - interval '2 hours' WHERE state = 'queued'`,
  );
  const job = await jobs.claim({ workerId: "w1", includeKinds: [KIND] });
  assert.ok(job !== null);
  await testDb.db.query(
    `UPDATE job SET claimed_at = now() - make_interval(mins => $1),
                    heartbeat_at = now() - make_interval(mins => $2) WHERE state = 'claimed'`,
    [minutes, lastHeartbeat],
  );
  return job;
}

/** The logged stretches in whole minutes; null for the one that is still running. */
async function minutes(threadKey = KEY): Promise<(number | null)[]> {
  return (await log.spans(threadKey)).map(({ from, to }) =>
    to === null ? null : Math.round((to.getTime() - from.getTime()) / MINUTE),
  );
}

describe("PgWorkLog", () => {
  for (const [name, end] of [
    ["finishes", (job: ClaimedJob) => jobs.finish(job.lease, { kind: "done", summary: "ok" })],
    [
      "is put back",
      (job: ClaimedJob) =>
        jobs.requeueWithoutAttempt(job.lease, { availableAt: new Date(0), reason: "paused" }),
    ],
    ["is superseded", (job: ClaimedJob) => jobs.supersede(job.job.id, "a new head")],
    ["is recovered from a hung worker", () => jobs.reap(10 ** 6, 60)],
  ] as const) {
    it(`records the running time of a job that ${name}, and not its time in the queue`, async () => {
      const job = await run(5);
      assert.deepEqual(await minutes(), [null], "a running job is reported without an end");
      await end(job);
      assert.deepEqual(await minutes(), [5]);
    });
  }

  it("adds one stretch per claim, also when the same job runs again", async () => {
    const first = await run(5);
    await jobs.requeueWithoutAttempt(first.lease, { availableAt: new Date(0), reason: "paused" });
    const second = await run(7);
    assert.equal(second.job.id, first.job.id);
    await jobs.finish(second.lease, { kind: "done", summary: "ok" });
    assert.deepEqual((await minutes()).sort(), [5, 7]);
    assert.deepEqual(await minutes("octo-org/widgets#8"), []);
  });

  it("does not count the time a job lay with a worker that was gone", async () => {
    await run(600, 580);
    await jobs.reap(60);
    assert.deepEqual(await minutes(), [20]);
  });

  it("follows its pull request through a repository rename", async () => {
    const threads = new PgThreadStore(testDb.db, { fence: unfenced("work log tests") });
    await threads.ensure(KEY, "octo-org/widgets", 7, "repo-42");
    const job = await run(5);
    await jobs.finish(job.lease, { kind: "done", summary: "ok" });
    await threads.ensure("octo-org/gadgets#7", "octo-org/gadgets", 7, "repo-42");
    assert.deepEqual(await minutes("octo-org/gadgets#7"), [5]);
    assert.deepEqual(await minutes(), []);
  });

  it("is pruned long after its pull request closed, and never while it is open", async () => {
    const threads = new PgThreadStore(testDb.db, { fence: unfenced("work log tests") });
    await threads.ensure(KEY, "octo-org/widgets", 7);
    const job = await run(5);
    await jobs.finish(job.lease, { kind: "done", summary: "ok" });
    await testDb.db.query(
      `UPDATE work_log SET started_at = started_at - interval '200 days',
                           ended_at = ended_at - interval '200 days'`,
    );
    const rules = retentionRules(DEFAULT_RETENTION_DAYS).filter((r) => r.table === "work_log");
    const pass = async () => {
      const [result] = await runRetention(driver, rules);
      return [result?.status, result?.rows];
    };
    assert.deepEqual(await pass(), ["done", 0]);
    assert.deepEqual(await minutes(), [5], "an open pull request keeps the time it has used");
    await threads.setClosed(KEY, true);
    assert.deepEqual(await pass(), ["done", 0], "closed only now");
    await testDb.db.query("UPDATE thread SET closed_at = now() - interval '200 days'");
    assert.deepEqual(await pass(), ["done", 1]);
  });
});

// Fair claiming against a real Postgres with claimers that race each other:
// a repository with a long backlog must not make the others wait.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import { unfenced } from "../../src/core/ownershipFence.js";
import { PgJobStore } from "../../src/core/queue.js";
import type { JobKind, NewJob } from "../../src/core/types.js";
import { stopNotice } from "./support/stopNotice.js";
import { openTestDb } from "./support/testDb.js";
import type { TestDb } from "./support/testDb.js";

const BUSY = "octo-org/busy";
const QUIET = ["octo-org/gadgets", "octo-org/gizmos", "octo-org/tools", "octo-org/widgets"];
const CLAIMERS = 8;
const fence = unfenced("queue tests without an owner");

let testDb: TestDb;

before(async () => {
  testDb = await openTestDb();
});

after(async () => {
  await testDb.close();
});

beforeEach(async () => {
  await testDb.db.query("TRUNCATE job, delivery, retry_budget, claim_turn RESTART IDENTITY");
});

function jobsOf(repo: string, count: number, kind: JobKind): NewJob[] {
  return Array.from({ length: count }, (_, n) => {
    const threadKey = `${repo}#${String(n + 1)}`;
    return { kind, threadKey, dedupeKey: `${threadKey}:${kind}`, payload: {} };
  });
}

/** Runs racing claimers until `claims` jobs were claimed; returns the repositories in the order the database served them. */
async function servedOrder(store: PgJobStore, claims: number): Promise<string[]> {
  let left = claims;
  const loop = async (workerId: string): Promise<void> => {
    while (left > 0) {
      left -= 1;
      const claimed = await store.claim({ workerId });
      assert.ok(claimed !== null, "there is work left");
      assert.equal(await store.finish(claimed.lease, { kind: "done", summary: "ok" }), true);
    }
  };
  await Promise.all(Array.from({ length: CLAIMERS }, (_, n) => loop(`host-a:${String(n)}`)));
  const rows = await testDb.db.query<{ repo_key: string; attempts: number }>(
    `SELECT repo_key, attempts FROM job WHERE state = 'done' ORDER BY claimed_at`,
  );
  assert.ok(
    rows.rows.every((row) => row.attempts === 1),
    "every job ran once",
  );
  return rows.rows.map((row) => row.repo_key);
}

describe("fair claims", () => {
  it("serves four quiet repositories in turn beside a backlog of 400 jobs, with 8 racing claimers", async () => {
    const store = new PgJobStore(testDb.db, { fence, onExhausted: stopNotice });
    // The backlog is older than everything else, so first in, first out would serve all of it first.
    for (const entry of jobsOf(BUSY, 400, "comment")) await store.enqueue(entry);
    for (const repo of QUIET) {
      for (const entry of jobsOf(repo, 3, "comment")) await store.enqueue(entry);
    }
    const order = await servedOrder(store, 30);
    // Three rounds of five repositories, then only the busy one has work left.
    for (const round of [order.slice(0, 5), order.slice(5, 10), order.slice(10, 15)]) {
      assert.deepEqual([...round].sort(), [BUSY, ...QUIET]);
    }
    assert.deepEqual(new Set(order.slice(15)), new Set([BUSY]));
  });

  it("remembers whose turn it is in the database, not in the worker", async () => {
    for (const repo of [BUSY, ...QUIET]) {
      const store = new PgJobStore(testDb.db, { fence, onExhausted: stopNotice });
      for (const entry of jobsOf(repo, 3, "comment")) await store.enqueue(entry);
    }
    const seen = new Set<string>();
    for (let n = 0; n < 5; n += 1) {
      const fresh = new PgJobStore(testDb.db, { fence, onExhausted: stopNotice });
      const claimed = await fresh.claim({ workerId: `host-${String(n)}:1` });
      seen.add(claimed?.job.threadKey.replace(/#.*/u, "") ?? "none");
    }
    assert.deepEqual([...seen].sort(), [BUSY, ...QUIET]);
  });

  it("claims a short job at once behind hundreds of queued agent jobs", async () => {
    const store = new PgJobStore(testDb.db, { fence, onExhausted: stopNotice });
    for (const entry of jobsOf(BUSY, 200, "run.internal-review")) await store.enqueue(entry);
    await store.enqueue({
      kind: "run.merge",
      threadKey: `${BUSY}#900`,
      dedupeKey: `${BUSY}#900:run.merge`,
      payload: {},
    });
    const kinds = [
      (await store.claim({ workerId: "host-a:1" }))?.job.kind,
      (await store.claim({ workerId: "host-a:1" }))?.job.kind,
    ];
    assert.deepEqual(kinds.sort(), ["run.internal-review", "run.merge"]);
  });

  it("never exceeds a limit while claimers race", async () => {
    const store = new PgJobStore(testDb.db, { fence, onExhausted: stopNotice });
    const total = 60;
    for (const repo of ["octo-org/gadgets", "octo-org/tools", "octo-org/widgets"]) {
      for (const entry of jobsOf(repo, total / 3, "run.internal-review")) {
        await store.enqueue(entry);
      }
    }
    const limits = { agentTotal: 5, defaultRepo: { agent: 2, sync: 1 }, perRepo: {} };
    let finished = 0;
    let most = 0;
    let mostInRepo = 0;
    const loop = async (workerId: string): Promise<void> => {
      while (finished < total) {
        const claimed = await store.claim({ workerId, limits });
        if (claimed === null) {
          await new Promise((resolve) => setTimeout(resolve, 2));
          continue;
        }
        // Long enough that the other claimers come round while this job runs.
        await new Promise((resolve) => setTimeout(resolve, 100));
        const seen = await testDb.db.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM job WHERE state = 'claimed' GROUP BY repo_key`,
        );
        const counts = seen.rows.map((row) => row.n);
        most = Math.max(
          most,
          counts.reduce((sum, n) => sum + n, 0),
        );
        mostInRepo = Math.max(mostInRepo, ...counts);
        await store.finish(claimed.lease, { kind: "done", summary: "ok" });
        finished += 1;
      }
    };
    await Promise.all(Array.from({ length: CLAIMERS }, (_, n) => loop(`host-a:${String(n)}`)));
    assert.equal(finished, total);
    assert.ok(most <= 5 && mostInRepo <= 2, `saw ${String(most)} and ${String(mostInRepo)}`);
    assert.ok(most > 2, "the claimers did run at the same time");
  });

  it("follows a job to its repository's new name", async () => {
    const store = new PgJobStore(testDb.db, { fence, onExhausted: stopNotice });
    const { jobId } = await store.enqueue({
      kind: "comment",
      threadKey: "octo-org/old-name#4@forge-b",
      dedupeKey: "octo-org/old-name#4@forge-b:comment",
      payload: {},
    });
    const repoKey = async (): Promise<string | undefined> =>
      (
        await testDb.db.query<{ repo_key: string }>(`SELECT repo_key FROM job WHERE id = $1`, [
          jobId,
        ])
      ).rows[0]?.repo_key;
    assert.equal(await repoKey(), "octo-org/old-name@forge-b");
    await testDb.db.query(`UPDATE job SET thread_key = 'octo-org/new-name#4@forge-b'`);
    assert.equal(await repoKey(), "octo-org/new-name@forge-b");
  });
});

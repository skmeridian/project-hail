// Fair claiming against a real Postgres with claimers that race each other:
// a repository with a long backlog must not make the others wait.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import { unfenced } from "../../src/core/ownershipFence.js";
import { PgJobStore } from "../../src/core/queue.js";
import type { JobKind, NewJob } from "../../src/core/types.js";
import { formatIssueThreadKey } from "../../src/util/threadKey.js";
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

  it("serves a quiet repository at once while 8 claimers keep a busy one going without end", async () => {
    const store = new PgJobStore(testDb.db, { fence, onExhausted: stopNotice });
    for (const entry of jobsOf(BUSY, 40, "run.internal-review")) await store.enqueue(entry);
    const quiet = jobsOf("octo-org/quiet", 5, "run.scan");
    let busyNumber = 40;
    let running = true;
    const loop = async (workerId: string): Promise<void> => {
      while (running) {
        const claimed = await store.claim({ workerId });
        assert.ok(claimed !== null, "the busy repository always has work");
        busyNumber += 1;
        const threadKey = `${BUSY}#${String(busyNumber)}`;
        const kind = "run.internal-review";
        await store.enqueue({ kind, threadKey, dedupeKey: `${threadKey}:${kind}`, payload: {} });
        await store.finish(claimed.lease, { kind: "done", summary: "ok" });
      }
    };
    const claimers = Array.from({ length: CLAIMERS }, (_, n) => loop(`host-a:${String(n)}`));
    const passed: number[] = [];
    try {
      for (const entry of quiet) {
        const { jobId } = await store.enqueue(entry);
        // From here on every claim that starts can see the job.
        const { rows } = await testDb.db.query<{ at: Date }>("SELECT clock_timestamp() AS at");
        const since = rows[0]?.at;
        assert.ok(since !== undefined);
        const look = async () =>
          (
            await testDb.db.query<{ claimed: boolean; before: string }>(
              `SELECT q.claimed_at IS NOT NULL AS claimed,
                      (SELECT count(*) FROM job b
                       WHERE b.repo_key = $2 AND b.claimed_at > $3 AND b.claimed_at < q.claimed_at
                      ) AS before
               FROM job q WHERE q.id = $1`,
              [jobId, BUSY, since],
            )
          ).rows[0];
        let seen = await look();
        while (seen?.claimed !== true) {
          await new Promise((resolve) => setTimeout(resolve, 5));
          seen = await look();
        }
        passed.push(Number(seen.before));
      }
    } finally {
      running = false;
      await Promise.all(claimers);
    }
    // Claims run one after another, so only the one that was choosing just then can go before it.
    assert.ok(Math.max(...passed) <= 1, `busy claims before the quiet one: ${passed.join(", ")}`);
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
      // A scan takes a place just as an agent run does.
      for (const [n, entry] of jobsOf(repo, total / 3, "run.internal-review").entries()) {
        const kind = n % 2 === 0 ? entry.kind : "run.scan";
        await store.enqueue({ ...entry, kind, dedupeKey: `${entry.threadKey}:${kind}` });
      }
    }
    const limits = { heavyTotal: 5, defaultRepo: { heavy: 2, sync: 1 }, perRepo: {} };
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

  it("reads why nothing is claimed while another claimer holds the lock", async () => {
    const store = new PgJobStore(testDb.db, { fence, onExhausted: stopNotice });
    for (const entry of jobsOf(BUSY, 3, "run.internal-review")) await store.enqueue(entry);
    const limits = { heavyTotal: 1, defaultRepo: { heavy: 1, sync: 1 }, perRepo: {} };
    assert.ok((await store.claim({ workerId: "host-a:1", limits })) !== null);
    let claimed = false;
    let waiting: Promise<unknown> = Promise.resolve();
    await testDb.db.transaction(async (tx) => {
      await tx.query(
        "SELECT pg_advisory_xact_lock(hashtextextended('hail.claim:' || current_schema(), 0))",
      );
      waiting = store.claim({ workerId: "host-a:2", limits }).then(() => (claimed = true));
      const [row, ...rest] = await store.dueJobs(["run.internal-review"]);
      assert.deepEqual([row?.due, row?.busy, row?.running, rest.length], [2, 0, 1, 0]);
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(claimed, false, "the claim itself does wait for the lock");
    });
    await waiting;
  });

  it("counts an issue's job, whose key holds the repository's id, as the repository's own", async () => {
    const store = new PgJobStore(testDb.db, { fence, onExhausted: stopNotice });
    const kind = "run.internal-review";
    const issue = formatIssueThreadKey("github", "77", 5);
    for (const entry of jobsOf(BUSY, 1, kind)) await store.enqueue(entry);
    await store.enqueue({
      kind,
      threadKey: issue,
      dedupeKey: "issue-job",
      payload: { repoKey: BUSY },
    });
    const limits = {
      heavyTotal: 5,
      defaultRepo: { heavy: 9, sync: 1 },
      perRepo: { [BUSY]: { heavy: 1, sync: 1 } },
    };
    const excluded = await store.claim({ workerId: "host-a:1", limits, excludeRepos: [BUSY] });
    assert.equal(excluded, null, "an excluded repository's issue stays queued too");
    const first = await store.claim({ workerId: "host-a:1", limits });
    assert.ok(first !== null);
    assert.equal(await store.claim({ workerId: "host-a:2", limits }), null, "one place, one job");
    await store.finish(first.lease, { kind: "done", summary: "ok" });
    const second = await store.claim({ workerId: "host-a:2", limits });
    assert.deepEqual(
      new Set([first.job.threadKey, second?.job.threadKey]),
      new Set([issue, `${BUSY}#1`]),
    );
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

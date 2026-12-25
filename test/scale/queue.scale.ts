// Several workers, several repositories and a few hundred pull requests on a
// real Postgres. Not part of `pnpm test` or `pnpm test:db`; see README.md.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, it } from "node:test";

import { CLAIM_SQL, claimNext, claimParams } from "../../src/core/claimSql.js";
import { connectDb } from "../../src/core/db.js";
import { createHandlerRegistry } from "../../src/core/handlers.js";
import { unfenced } from "../../src/core/ownershipFence.js";
import { PgJobStore } from "../../src/core/queue.js";
import { PgRuntimeConfigStore } from "../../src/core/runtimeConfig.js";
import { JOB_KINDS } from "../../src/core/types.js";
import type { ClaimLimits, Handler, JobKind, NewJob } from "../../src/core/types.js";
import { startWorker } from "../../src/core/worker.js";
import { prRefFromThreadKey, threadKeyFor } from "../../src/forge/types.js";
import type { PrRef } from "../../src/forge/types.js";
import { inMergeLine } from "../../src/pipeline/ordering/mergeLine.js";
import { PgMergeLineStore } from "../../src/pipeline/stores/mergeLine.js";
import { readable } from "../../src/pipeline/types.js";
import { stopNotice } from "../core/support/stopNotice.js";
import { openTestDb, testDatabaseUrl } from "../core/support/testDb.js";
import { FakeCodeHost } from "../fakes/fakeCodeHost.js";
import { MemoryLogger } from "../fakes/logger.js";
import { systemClock } from "../workspace/support/harness.js";

const fence = unfenced("a load test without an owner");

const WORKERS = 6;
const BUSY = "octo-org/busy";
const SMALL = ["gadgets", "gears", "gizmos", "tools", "widgets"].map((name) => `octo-org/${name}`);
const BUSY_PRS = 200;
const SMALL_PRS = 20;
/** Every fifth pull request changes the same file as the others of its repository. */
const SHARED_EVERY = 5;
const LIMITS: ClaimLimits = {
  agentTotal: 8,
  defaultRepo: { agent: 4, sync: 1 },
  perRepo: {},
};
/** How long a stand-in agent works: long enough that the limits, not the queue, bound the agent jobs. */
const AGENT_MS = 400;
/** How long the code host takes to merge, so that merges of one repository would meet. */
const MERGE_MS = 100;

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const jobOf = (kind: JobKind, threadKey: string): NewJob => ({
  kind,
  threadKey,
  dedupeKey: `${threadKey}:${kind}`,
  payload: {},
});

const repoOf = (threadKey: string): string => threadKey.replace(/#\d+$/u, "");

const sharesFile = (threadKey: string): boolean =>
  Number(threadKey.split("#")[1]) % SHARED_EVERY === 0;

/** Counts what runs at the same time, in all workers together and per key. */
class Gauge {
  readonly most = new Map<string, number>();
  private readonly running = new Map<string, number>();

  async during(keys: readonly string[], work: () => Promise<void>): Promise<void> {
    const add = (key: string, by: number): void => {
      const now = (this.running.get(key) ?? 0) + by;
      this.running.set(key, now);
      this.most.set(key, Math.max(this.most.get(key) ?? 0, now));
    };
    for (const key of keys) add(key, 1);
    try {
      await work();
    } finally {
      for (const key of keys) add(key, -1);
    }
  }
}

describe("the queue at scale", () => {
  it("runs a few hundred pull requests of six repositories fairly, within the limits, each job once", async (t) => {
    const testDb = await openTestDb();
    const pools = Array.from({ length: WORKERS }, () =>
      connectDb({
        connectionString: testDatabaseUrl(),
        schema: testDb.schema,
        maxConnections: 4,
        retry: { attempts: 1, delayMs: 0 },
      }),
    );
    try {
      const host = new FakeCodeHost();
      const agents = new Gauge();
      const threads = new Gauge();
      const merges = new Gauge();
      const runs = new Map<string, number>();
      const merged: string[] = [];
      let waits = 0;
      let finished: () => void = () => undefined;
      const allMerged = new Promise<void>((resolve) => {
        finished = resolve;
      });

      const seed = new PgJobStore(testDb.db, { fence, onExhausted: stopNotice });
      let total = 0;
      // The busy repository's backlog is the oldest work in the queue.
      for (const [slug, count] of [
        [BUSY, BUSY_PRS],
        ...SMALL.map((repo) => [repo, SMALL_PRS] as const),
      ] as const) {
        for (let n = 1; n <= count; n += 1) {
          const own = { path: `src/change-${String(n)}.ts`, status: "modified" as const };
          const shared = { path: "src/registry.ts", status: "modified" as const };
          const pr = host.addPr({ slug, files: n % SHARED_EVERY === 0 ? [own, shared] : [own] });
          await seed.enqueue(jobOf("pr.opened", threadKeyFor(pr.ref, host.forgeId)));
          total += 1;
        }
      }

      const handlers = (line: PgMergeLineStore): Partial<Record<JobKind, Handler>> => {
        const refOf = (threadKey: string): PrRef => {
          const ref = prRefFromThreadKey(threadKey, host.forgeId);
          assert.ok(ref !== null);
          return ref;
        };
        const counted =
          (handler: Handler): Handler =>
          async (ctx) => {
            const id = String(ctx.job.id);
            runs.set(id, (runs.get(id) ?? 0) + 1);
            let outcome: Awaited<ReturnType<Handler>> | undefined;
            await threads.during([ctx.job.threadKey], async () => {
              outcome = await handler(ctx);
            });
            assert.ok(outcome !== undefined);
            return outcome;
          };
        return {
          "pr.opened": counted((ctx) =>
            Promise.resolve({
              kind: "done",
              summary: "routed",
              followUps: [jobOf("run.internal-review", ctx.job.threadKey)],
            }),
          ),
          "run.internal-review": counted(async (ctx) => {
            const { threadKey } = ctx.job;
            await agents.during(["all", repoOf(threadKey)], () => pause(AGENT_MS));
            return {
              kind: "done",
              summary: "reviewed",
              followUps: [jobOf("run.merge", threadKey)],
            };
          }),
          "run.merge": counted(async (ctx) => {
            const { threadKey } = ctx.job;
            const ref = refOf(threadKey);
            const pull = await host.prs.get(ref);
            const decision = await inMergeLine(
              {
                store: line,
                policy: { order: "overlap", maxWaitMs: 600_000, ignores: () => false },
              },
              {
                threadKey,
                host,
                pull,
                files: readable(await host.prs.files(ref)),
                now: systemClock.now(),
                log: ctx.log,
              },
              { kind: "merge", head: pull.headSha },
            );
            if (decision.kind !== "merge") {
              waits += 1;
              const again = {
                ...jobOf("run.merge", threadKey),
                availableAt: new Date(Date.now() + 50),
              };
              return { kind: "done", summary: "waits for its turn", followUps: [again] };
            }
            const merge = async (): Promise<void> => {
              await pause(MERGE_MS);
              await host.prs.merge(ref, { method: "squash", expectedHead: pull.headSha });
            };
            await merges.during(sharesFile(threadKey) ? [repoOf(threadKey)] : [], merge);
            merged.push(threadKey);
            if (merged.length === total) finished();
            return { kind: "done", summary: "merged" };
          }),
        };
      };

      const started = performance.now();
      const workers = await Promise.all(
        pools.map((db, n) => {
          const registry = createHandlerRegistry();
          const line = new PgMergeLineStore(db, { isShadow: () => false, fence });
          for (const [kind, handler] of Object.entries(handlers(line))) {
            registry.register(kind as JobKind, handler);
          }
          return startWorker(
            {
              store: new PgJobStore(db, { fence, onExhausted: stopNotice }),
              registry,
              clock: systemClock,
              log: new MemoryLogger(),
              claimLimits: { configured: LIMITS, store: new PgRuntimeConfigStore(db) },
            },
            {
              workerId: `host-${String(n)}:1:a`,
              mode: "loop",
              capabilities: new Set(["workspace", "agent"]),
              pollMs: 20,
              caps: { total: 6, long: 2 },
            },
          );
        }),
      );
      await allMerged;
      const seconds = (performance.now() - started) / 1000;
      for (const worker of workers) worker.stop();
      await Promise.all(workers.map((worker) => worker.done));

      const jobs = [...runs.values()].reduce((sum, n) => sum + n, 0);
      const lastSmall = merged.findLastIndex((key) => repoOf(key) !== BUSY);
      const busyLeft = merged.slice(lastSmall + 1).length;
      t.diagnostic(
        `${String(total)} pull requests, ${String(jobs)} jobs in ${seconds.toFixed(1)} s ` +
          `(${(jobs / seconds).toFixed(0)} jobs/s, ${(total / seconds).toFixed(1)} merges/s) ` +
          `with ${String(WORKERS)} workers`,
      );
      t.diagnostic(
        `most agent jobs at once: ${String(agents.most.get("all"))} overall, ` +
          `${String(agents.most.get(BUSY))} in the busy repository`,
      );
      t.diagnostic(
        `the small repositories were done with ${String(busyLeft)} of ${String(BUSY_PRS)} ` +
          `busy pull requests still open; ${String(waits)} waits for a turn to merge`,
      );

      // Each job ran once, each pull request was merged once, and no two jobs of one ran together.
      assert.ok([...runs.values()].every((count) => count === 1));
      assert.equal(new Set(merged).size, total);
      assert.equal(merged.length, total);
      assert.ok([...threads.most.values()].every((most) => most === 1));
      const states = await testDb.db.query<{ state: string; attempts: number }>(
        "SELECT DISTINCT state, attempts FROM job",
      );
      assert.deepEqual(states.rows, [{ state: "done", attempts: 1 }]);

      // The limits held over all workers, and were reached.
      assert.equal(agents.most.get("all"), LIMITS.agentTotal);
      for (const repo of [BUSY, ...SMALL]) {
        assert.ok((agents.most.get(repo) ?? 0) <= LIMITS.defaultRepo.agent, repo);
      }

      // Under first in, first out the small repositories would have come last.
      assert.ok(busyLeft >= BUSY_PRS / 4, `${String(busyLeft)} left`);

      // Pull requests that share a file merged one after another, and some had to wait for it.
      assert.ok(waits > 0, "no two of them were ready at the same time");
      assert.ok([...merges.most.values()].every((most) => most === 1));
    } finally {
      await Promise.all(pools.map((db) => db.close()));
      await testDb.close();
    }
  });

  it("claims quickly from a queue with tens of thousands of rows", async (t) => {
    const testDb = await openTestDb();
    const { db } = testDb;
    try {
      const kinds = `(ARRAY['run.internal-review','comment','run.merge','run.fixer'])[1 + i % 4]`;
      await db.query(
        `INSERT INTO job (kind, dedupe_key, thread_key)
         SELECT ${kinds}, 'b' || i, 'octo-org/busy#' || i FROM generate_series(1, 50000) i`,
      );
      await db.query(
        `INSERT INTO job (kind, dedupe_key, thread_key)
         SELECT ${kinds}, 's' || r || '-' || i, 'octo-org/small-' || r || '#' || i
         FROM generate_series(1, 50) r, generate_series(1, 20) i`,
      );
      await db.query(
        `INSERT INTO job (kind, dedupe_key, thread_key, state, finished_at)
         SELECT 'comment', 'd' || i, 'octo-org/busy#' || i, 'done', now()
         FROM generate_series(1, 50000) i`,
      );
      await db.query("VACUUM ANALYZE job");
      const attempt = () => ({
        workerId: "host-a:1:a",
        kinds: JOB_KINDS,
        priorityThreads: [],
        token: randomUUID(),
        limits: { agentTotal: 1000, defaultRepo: { agent: 500, sync: 1 }, perRepo: {} },
      });
      const times: number[] = [];
      for (let n = 0; n < 200; n += 1) {
        const start = performance.now();
        assert.ok((await db.transaction((tx) => claimNext(tx, attempt()))) !== null);
        times.push(performance.now() - start);
      }
      times.sort((a, b) => a - b);
      const at = (share: number): number => times[Math.floor(times.length * share)] ?? 0;
      t.diagnostic(`claim: median ${at(0.5).toFixed(1)} ms, 95% under ${at(0.95).toFixed(1)} ms`);
      const plan = await db.query<{ "QUERY PLAN": string }>(
        `EXPLAIN ${CLAIM_SQL}`,
        claimParams(attempt()),
      );
      const text = plan.rows.map((row) => row["QUERY PLAN"]).join("\n");
      assert.match(text, /job_queued_repo_kind/u, "the claim uses its index");
      // Without the index one claim takes seconds; this leaves room for a slow host.
      assert.ok(at(0.5) < 500, `median ${at(0.5).toFixed(1)} ms`);
    } finally {
      await testDb.close();
    }
  });
});

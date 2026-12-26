/**
 * The shared behavioural suite of the job store, contract v2. Every
 * implementation runs the same cases: the in-memory fake in
 * `jobStore.conformance.test.ts`, and the Postgres store from its own
 * `*.dbtest.ts` by calling {@link jobStoreConformance} with a factory.
 *
 * A case uses only the `JobStore` contract and the harness below, so a pass
 * means the same thing for every store.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type {
  ClaimedJob,
  ClaimLimits,
  Job,
  JobKind,
  JobStore,
  JsonObject,
  NewJob,
  PayloadMergers,
} from "../../src/core/types.js";

/** A store under test, with the means to move its clock. */
export interface JobStoreHarness {
  readonly store: JobStore;
  /** The store's current time (its own clock, not the test process's). */
  now(): Date | Promise<Date>;
  /**
   * Makes `ms` pass for the store. A store on a real clock may implement it
   * by shifting the rows' timestamps into the past instead.
   */
  advance(ms: number): void | Promise<void>;
  /** Releases what the harness holds (a connection, a schema). */
  close?(): void | Promise<void>;
}

/** Builds an empty store that merges queued payloads with `mergers`. */
export type JobStoreFactory = (options: {
  readonly mergers: PayloadMergers;
}) => JobStoreHarness | Promise<JobStoreHarness>;

/** Payload field that makes {@link CONFORMANCE_MERGERS} throw, to prove a write is all-or-nothing. */
export const POISON_FIELD = "conformancePoison";

/**
 * The per-kind mergers every factory is asked to install:
 * `run.merge` drops the head-bound `verdictId` when the head changes, and
 * `run.cleanup-workspace` rejects a merge whose incoming payload is poisoned.
 */
export const CONFORMANCE_MERGERS: PayloadMergers = {
  "run.merge": (queued, incoming) => {
    const moved =
      typeof queued["headSha"] === "string" &&
      typeof incoming["headSha"] === "string" &&
      queued["headSha"] !== incoming["headSha"];
    const { verdictId, ...rest } = queued;
    return { ...(moved || verdictId === undefined ? rest : queued), ...incoming };
  },
  "run.cleanup-workspace": (queued, incoming) => {
    if (incoming[POISON_FIELD] === true) throw new Error("conformance: merge refused");
    return { ...queued, ...incoming };
  },
};

const THREAD = "octo-org/widgets#1";
const OTHER_THREAD = "octo-org/widgets#2";
const WORKER_A = "host-a:1:g1";
const WORKER_B = "host-b:7:g1";

function job(kind: JobKind, payload: JsonObject = {}, threadKey = THREAD, suffix = ""): NewJob {
  return { kind, threadKey, dedupeKey: `${threadKey}:${kind}${suffix}`, payload };
}

/**
 * Registers the suite under `name`. Call it at module level of a test file.
 */
export function jobStoreConformance(name: string, make: JobStoreFactory): void {
  async function withStore(run: (h: JobStoreHarness) => Promise<void>): Promise<void> {
    const harness = await make({ mergers: CONFORMANCE_MERGERS });
    try {
      await run(harness);
    } finally {
      await harness.close?.();
    }
  }
  async function claimOne(store: JobStore, workerId = WORKER_A): Promise<ClaimedJob> {
    const claimed = await store.claim({ workerId });
    assert.ok(claimed !== null, "expected a claimable job");
    return claimed;
  }
  async function read(store: JobStore, id: string): Promise<Job> {
    const row = await store.get(id);
    assert.ok(row !== null, `job ${id} exists`);
    return row;
  }
  const queuedOf = (store: JobStore, threadKey = THREAD): Promise<Job[]> =>
    store.list({ states: ["queued"], threadKey });

  describe(`job store conformance: ${name}`, () => {
    it("declares that follow-ups are stored with the ending", () =>
      withStore(({ store }) => {
        assert.equal(store.transactionalFollowUps, true);
        return Promise.resolve();
      }));

    it("records a delivery once per forge and enqueues nothing on a replay", () =>
      withStore(async ({ store }) => {
        const delivery = { deliveryId: "d-1", event: "poll", action: null, repo: null };
        const first = await store.ingest({ ...delivery, payload: {} }, [
          job("comment", {}, THREAD, ":1"),
        ]);
        assert.equal(first.duplicate, false);
        assert.equal(first.jobs.length, 1);
        const again = await store.ingest({ ...delivery, payload: {} }, [
          job("comment", {}, THREAD, ":2"),
        ]);
        assert.equal(again.duplicate, true);
        assert.equal((await queuedOf(store)).length, 1);
        // The same id from another forge is another delivery.
        const other = await store.ingest({ ...delivery, payload: {}, forgeId: "second" }, [
          job("comment", {}, THREAD, ":3"),
        ]);
        assert.equal(other.duplicate, false);
        assert.equal((await queuedOf(store)).length, 2);
      }));

    it("keeps one queued row per dedupe key and merges payloads, keeping fields the newer one lacks", () =>
      withStore(async ({ store }) => {
        const first = await store.enqueue(job("run.fixer", { mode: "full", pr: 1 }));
        const second = await store.enqueue(job("run.fixer", { headSha: "h2" }));
        assert.equal(first.created, true);
        assert.deepEqual(second, { jobId: first.jobId, created: false });
        assert.deepEqual((await read(store, first.jobId)).payload, {
          mode: "full",
          pr: 1,
          headSha: "h2",
        });
      }));

    it("merges a queued twin with the merge function of its kind", () =>
      withStore(async ({ store }) => {
        const { jobId } = await store.enqueue(
          job("run.merge", { headSha: "h1", verdictId: "v-1", mode: "queue" }),
        );
        await store.enqueue(job("run.merge", { headSha: "h2" }));
        // The head moved: the head-bound field is gone, the rest is kept.
        assert.deepEqual((await read(store, jobId)).payload, { headSha: "h2", mode: "queue" });
      }));

    it("lets a claimed job have one queued twin, and never two", () =>
      withStore(async ({ store }) => {
        await store.enqueue(job("run.fixer", { n: 1 }));
        const claimed = await claimOne(store);
        const twin = await store.enqueue(job("run.fixer", { n: 2 }));
        assert.equal(twin.created, true);
        assert.notEqual(twin.jobId, claimed.job.id);
        assert.equal((await store.enqueue(job("run.fixer", { n: 3 }))).created, false);
        assert.equal((await queuedOf(store)).length, 1);
      }));

    it("claims at most one job per thread, and never a job that is not due", () =>
      withStore(async (h) => {
        const { store } = h;
        const now = await h.now();
        await store.enqueue(job("comment", {}, THREAD, ":1"));
        await store.enqueue(job("comment", {}, THREAD, ":2"));
        await store.enqueueAt(
          job("comment", {}, OTHER_THREAD, ":1"),
          new Date(now.getTime() + 60_000),
        );
        const first = await claimOne(store);
        assert.equal(first.job.threadKey, THREAD);
        assert.equal(await store.claim({ workerId: WORKER_B }), null, "thread busy, other not due");
        await h.advance(61_000);
        const second = await claimOne(store, WORKER_B);
        assert.equal(second.job.threadKey, OTHER_THREAD);
      }));

    it("honours the kind filters of a claim", () =>
      withStore(async ({ store }) => {
        await store.enqueue(job("run.fixer"));
        await store.enqueue(job("comment", {}, OTHER_THREAD));
        assert.equal(await store.claim({ workerId: WORKER_A, includeKinds: ["review"] }), null);
        assert.equal(
          await store.claim({ workerId: WORKER_A, excludeKinds: ["run.fixer", "comment"] }),
          null,
        );
        const claimed = await store.claim({ workerId: WORKER_A, includeKinds: ["comment"] });
        assert.equal(claimed?.job.kind, "comment");
      }));

    it("lets repositories take turns, however long one repository's backlog is", () =>
      withStore(async ({ store }) => {
        const add = (repo: string, count: number): Promise<unknown> =>
          Promise.all(
            Array.from({ length: count }, (_, n) =>
              store.enqueue(job("comment", {}, `${repo}#${String(n + 1)}`)),
            ),
          );
        await add("octo-org/busy", 6);
        await add("octo-org/gadgets", 2);
        await add("octo-org/widgets", 1);
        // The same path on another forge is another repository.
        await store.enqueue(job("comment", {}, "octo-org/widgets#1@forge-b"));
        const order: string[] = [];
        for (let n = 0; n < 10; n += 1) {
          order.push((await claimOne(store)).job.threadKey.replace(/#[0-9]+/u, ""));
        }
        const others = ["octo-org/gadgets", "octo-org/widgets", "octo-org/widgets@forge-b"];
        assert.deepEqual(order.slice(0, 4).sort(), ["octo-org/busy", ...others]);
        assert.deepEqual(order.slice(4, 6).sort(), ["octo-org/busy", "octo-org/gadgets"]);
        assert.deepEqual(new Set(order.slice(6)), new Set(["octo-org/busy"]));
      }));

    it("gives agent work and short jobs of one repository separate turns", () =>
      withStore(async ({ store }) => {
        for (let n = 1; n <= 5; n += 1) {
          await store.enqueue(job("comment", {}, `octo-org/widgets#${String(n)}`));
        }
        await store.enqueue(job("run.fixer", {}, "octo-org/widgets#9"));
        const kinds = [(await claimOne(store)).job.kind, (await claimOne(store)).job.kind];
        assert.deepEqual(kinds.sort(), ["comment", "run.fixer"]);
      }));

    it("never starves a quiet repository beside one whose work never ends", () =>
      withStore(async ({ store }) => {
        let number = 0;
        const add = (repo: string, kind: JobKind): Promise<unknown> => {
          number += 1;
          return store.enqueue(job(kind, {}, `${repo}#${String(number)}`));
        };
        const heavy = ["run.internal-review", "run.scan", "run.fixer", "run.measure"] as const;
        for (let n = 0; n < 20; n += 1) await add("octo-org/busy", heavy[n % 4] ?? "run.scan");
        for (let round = 0; round < 6; round += 1) {
          // The busy one is served again and again, and gets new work each time.
          for (let n = 0; n < 5; n += 1) {
            const claimed = await claimOne(store);
            assert.match(claimed.job.threadKey, /^octo-org\/busy#/u);
            await store.finish(claimed.lease, { kind: "done", summary: "ok" });
            await add("octo-org/busy", heavy[n % 4] ?? "run.scan");
          }
          // One job of the quiet one, the youngest of all, is the very next.
          await add("octo-org/quiet", heavy[round % 4] ?? "run.scan");
          const next = await claimOne(store);
          assert.match(next.job.threadKey, /^octo-org\/quiet#/u, `round ${String(round)}`);
          await store.finish(next.lease, { kind: "done", summary: "ok" });
        }
      }));

    it("serves a priority thread first within its repository, not before another's turn", () =>
      withStore(async ({ store }) => {
        for (const thread of ["octo-org/widgets#1", "octo-org/widgets#2", "octo-org/widgets#3"]) {
          await store.enqueue(job("comment", {}, thread));
        }
        await store.enqueue(job("comment", {}, "octo-org/gadgets#1"));
        const next = async (): Promise<string> => {
          const claimed = await store.claim({
            workerId: WORKER_A,
            priorityThreads: ["octo-org/widgets#3", "octo-org/widgets#2"],
          });
          return claimed?.job.threadKey ?? "none";
        };
        const order = [await next(), await next(), await next(), await next()];
        assert.deepEqual(
          order.filter((thread) => thread.startsWith("octo-org/widgets")),
          ["octo-org/widgets#2", "octo-org/widgets#1", "octo-org/widgets#3"],
        );
        assert.ok(order.indexOf("octo-org/gadgets#1") < 2, "the other repository kept its turn");
      }));

    it("limits heavy and sync jobs per repository and heavy jobs overall, never short jobs", () =>
      withStore(async ({ store }) => {
        const repos = ["octo-org/gadgets", "octo-org/tools@forge-b", "octo-org/widgets"];
        for (const repo of repos) {
          const [name = "", forge] = repo.split("@");
          for (let n = 1; n <= 3; n += 1) {
            const thread = (offset: number): string =>
              `${name}#${String(offset + n)}${forge === undefined ? "" : `@${forge}`}`;
            await store.enqueue(job("run.internal-review", {}, thread(0)));
            await store.enqueue(job("run.update-branch", {}, thread(10)));
            await store.enqueue(job("comment", {}, thread(20)));
          }
        }
        const limits: ClaimLimits = {
          heavyTotal: 4,
          defaultRepo: { heavy: 2, sync: 1 },
          perRepo: { "octo-org/tools@forge-b": { heavy: 1, sync: 2 } },
        };
        const held: ClaimedJob[] = [];
        for (;;) {
          const claimed = await store.claim({ workerId: WORKER_A, limits });
          if (claimed === null) break;
          held.push(claimed);
        }
        const count = (kind: JobKind, repo = ""): number =>
          held.filter((c) => c.job.kind === kind && c.job.threadKey.startsWith(repo)).length;
        assert.equal(count("comment"), 9, "short jobs are not limited");
        assert.equal(count("run.internal-review"), 4, "the overall limit");
        assert.equal(count("run.internal-review", "octo-org/tools"), 1, "its own limit");
        assert.ok(count("run.internal-review", "octo-org/gadgets") <= 2);
        assert.equal(count("run.update-branch", "octo-org/tools"), 2);
        assert.equal(count("run.update-branch"), 4);

        // A finished job frees its place for the next one, on any worker.
        const done = held.find((c) => c.job.kind === "run.internal-review");
        assert.ok(done !== undefined);
        await store.finish(done.lease, { kind: "done", summary: "ok" });
        const next = await store.claim({ workerId: WORKER_B, limits });
        assert.equal(next?.job.kind, "run.internal-review");
        assert.equal(await store.claim({ workerId: WORKER_B, limits }), null);
      }));

    it("counts due, busy and running jobs by repository and kind, and changes nothing", () =>
      withStore(async (h) => {
        const { store } = h;
        const kind = "run.internal-review";
        for (const n of [1, 2]) await store.enqueue(job(kind, {}, `octo-org/widgets#${String(n)}`));
        assert.equal((await store.claim({ workerId: WORKER_A }))?.job.kind, kind);
        await store.enqueue(job("comment", {}, "octo-org/widgets#1"));
        await store.enqueue(job("run.scan", {}, "octo-org/tools#1"));
        const later = new Date((await h.now()).getTime() + 3_600_000);
        await store.enqueueAt(job("comment", {}, "octo-org/gadgets#1"), later);
        await h.advance(5_000);

        const before = await store.list();
        const found = await store.dueJobs([kind, "comment"]);
        const rows = found.map(({ waitedSeconds, ...row }) => ({
          ...row,
          waited: waitedSeconds >= 5,
        }));
        assert.deepEqual(
          rows.sort((a, b) => a.kind.localeCompare(b.kind)),
          [
            {
              ...{ repo: "octo-org/widgets", kind: "comment" },
              ...{ due: 1, busy: 1, running: 0, agentsPaused: 0, waited: false },
            },
            {
              ...{ repo: "octo-org/widgets", kind },
              ...{ due: 1, busy: 0, running: 1, agentsPaused: 0, waited: true },
            },
          ],
          "neither the kind that was not asked for nor the job of later",
        );
        assert.deepEqual(await store.list(), before);
      }));

    it("counts the jobs that were put back because their agents are paused", () =>
      withStore(async (h) => {
        const availableAt = new Date((await h.now()).getTime() + 3_600_000);
        for (const [n, reason] of ["runners-paused", "rate-limited"].entries()) {
          await h.store.enqueue(job("run.fixer", {}, `octo-org/widgets#${String(n)}`));
          const claimed = await h.store.claim({ workerId: WORKER_A });
          assert.ok(claimed !== null);
          await h.store.requeueWithoutAttempt(claimed.lease, { availableAt, reason });
        }
        const [row, ...rest] = await h.store.dueJobs(["run.fixer"]);
        assert.deepEqual([row?.due, row?.agentsPaused, rest.length], [0, 1, 0]);
      }));

    it("gives an excluded repository no turn, so it is served first once it may be", () =>
      withStore(async ({ store }) => {
        const ours = "octo-org/widgets";
        const foreign = "octo-org/gadgets@forge-b";
        for (const n of [1, 2, 3]) {
          await store.enqueue(job("run.fixer", {}, `octo-org/gadgets#${String(n)}@forge-b`));
          await store.enqueue(job("comment", {}, `octo-org/gadgets#${String(n + 10)}@forge-b`));
          await store.enqueue(job("run.fixer", {}, `${ours}#${String(n)}`));
        }
        const next = async (excludeRepos: readonly string[]): Promise<string | undefined> =>
          (await store.claim({ workerId: WORKER_A, excludeRepos }))?.job.threadKey;
        assert.equal(await next([foreign]), `${ours}#1`);
        assert.equal(await next([foreign]), `${ours}#2`);
        const untouched = (await store.list()).filter((found) =>
          found.threadKey.endsWith("@forge-b"),
        );
        assert.ok(untouched.every((found) => found.state === "queued" && found.attempts === 0));
        const both = [await next([]), await next([])];
        assert.ok(
          both.every((thread) => thread?.endsWith("@forge-b")),
          "both of its lanes kept their place in front",
        );
        assert.equal(await next([foreign]), `${ours}#3`);
        assert.equal(await next([foreign]), undefined);
      }));

    it("serves the rest of a repository beside a priority thread that always has work", () =>
      withStore(async ({ store }) => {
        const busy = "octo-org/widgets#9";
        await store.enqueue(job("comment", {}, busy));
        for (let n = 1; n <= 3; n += 1) {
          await store.enqueue(job("comment", {}, `octo-org/widgets#${String(n)}`));
        }
        const order: string[] = [];
        for (let turn = 0; turn < 7; turn += 1) {
          const claimed = await store.claim({ workerId: WORKER_A, priorityThreads: [busy] });
          assert.ok(claimed !== null);
          order.push(claimed.job.threadKey);
          await store.finish(claimed.lease, { kind: "done", summary: "ok" });
          if (claimed.job.threadKey === busy) await store.enqueue(job("comment", {}, busy));
        }
        assert.deepEqual(
          order.map((thread) => thread.slice(-1)),
          ["9", "1", "9", "2", "9", "3", "9"],
        );
      }));

    it("issues a fresh lease token with every claim and refuses a lease without one", () =>
      withStore(async ({ store }) => {
        await store.enqueue(job("comment"));
        const first = await claimOne(store);
        assert.equal(typeof first.lease.token, "string");
        assert.ok((first.lease.token ?? "").length >= 8, "the token is not guessable from the row");
        const { jobId, workerId, attempt } = first.lease;
        const tokenless = { jobId, workerId, attempt };
        assert.equal(await store.heartbeat(tokenless), false);
        assert.equal(await store.finish(tokenless, { kind: "done", summary: "x" }), false);
        assert.equal(await store.heartbeat({ ...first.lease, token: "guess" }), false);
        assert.equal(await store.fail(first.lease, { error: "again", retry: true }), true);
        const second = await claimOne(store);
        assert.notEqual(second.lease.token, first.lease.token);
        assert.equal(second.lease.attempt, 2);
      }));

    it("never lets a refunded attempt revive a stale lease", () =>
      withStore(async (h) => {
        const { store } = h;
        await store.enqueue(job("comment"));
        const stale = await claimOne(store);
        const now = await h.now();
        assert.equal(
          await store.requeueWithoutAttempt(stale.lease, {
            availableAt: now,
            reason: "rate-limited",
          }),
          "requeued",
        );
        assert.equal((await read(store, stale.job.id)).attempts, 0, "the attempt was refunded");
        // Same worker, same attempt number: only the token tells the two claims apart.
        const fresh = await claimOne(store);
        assert.equal(fresh.lease.workerId, stale.lease.workerId);
        assert.equal(fresh.lease.attempt, stale.lease.attempt);
        assert.notEqual(fresh.lease.token, stale.lease.token);

        assert.equal(await store.heartbeat(stale.lease), false);
        assert.equal(await store.finish(stale.lease, { kind: "done", summary: "stale" }), false);
        assert.equal(await store.fail(stale.lease, { error: "stale", retry: false }), false);
        assert.equal(
          await store.requeueWithoutAttempt(stale.lease, { availableAt: now, reason: "x" }),
          "lease-lost",
        );
        const row = await read(store, fresh.job.id);
        assert.equal(row.state, "claimed");
        assert.equal(row.outcome, null);
        assert.equal(await store.finish(fresh.lease, { kind: "done", summary: "fresh" }), true);
      }));

    it("stores follow-ups with the finish, and none when the lease is lost", () =>
      withStore(async ({ store }) => {
        await store.enqueue(job("run.internal-review"));
        const claimed = await claimOne(store);
        const next = job("run.merge", { headSha: "h1" });
        assert.equal(
          await store.finish(claimed.lease, { kind: "done", summary: "ok" }, [next]),
          true,
        );
        assert.equal((await read(store, claimed.job.id)).state, "done");
        assert.deepEqual(
          (await queuedOf(store)).map((row) => row.kind),
          ["run.merge"],
        );

        // A second finish with the now-dead lease writes nothing at all.
        const late = job("run.fixer", { late: true });
        assert.equal(
          await store.finish(claimed.lease, { kind: "done", summary: "again" }, [late]),
          false,
        );
        assert.deepEqual(
          (await queuedOf(store)).map((row) => row.kind),
          ["run.merge"],
        );
      }));

    it("does not leave the follow-ups of a superseded job queued", () =>
      withStore(async ({ store }) => {
        await store.enqueue(job("run.internal-review"));
        const claimed = await claimOne(store);
        assert.equal(await store.supersede(claimed.job.id, "newer-head"), true);
        const done = { kind: "done" as const, summary: "too late" };
        assert.equal(await store.finish(claimed.lease, done, [job("run.merge")]), false);
        assert.deepEqual(await queuedOf(store), []);
        assert.equal((await read(store, claimed.job.id)).outcome?.kind, "superseded");
      }));

    it("finishes with follow-ups as one write: a follow-up that cannot be stored undoes the finish", () =>
      withStore(async ({ store }) => {
        // A queued row the poisoned follow-up will try to merge into.
        const cleanup = job("run.cleanup-workspace", { keep: true }, OTHER_THREAD);
        await store.enqueue(cleanup);
        await store.enqueue(job("run.internal-review"));
        const claimed = await store.claim({
          workerId: WORKER_A,
          includeKinds: ["run.internal-review"],
        });
        assert.ok(claimed !== null);
        const good = job("run.merge", { headSha: "h1" });
        const poisoned = { ...cleanup, payload: { [POISON_FIELD]: true } };
        await assert.rejects(
          store.finish(claimed.lease, { kind: "done", summary: "ok" }, [good, poisoned]),
        );
        // Neither the ending nor the first follow-up was stored.
        const row = await read(store, claimed.job.id);
        assert.equal(row.state, "claimed");
        assert.equal(row.outcome, null);
        assert.deepEqual(await queuedOf(store), []);
        assert.deepEqual((await queuedOf(store, OTHER_THREAD))[0]?.payload, { keep: true });
        // The lease still holds, so the worker can end the job properly.
        assert.equal(
          await store.finish(claimed.lease, { kind: "done", summary: "ok" }, [good]),
          true,
        );
        assert.equal((await queuedOf(store)).length, 1);
      }));

    it("stores the notice job with a terminal failure, and not with a retry or a lost lease", () =>
      withStore(async ({ store }) => {
        const notice = job("run.notice", { reason: "handler-error" }, THREAD, ":job-failed");
        await store.enqueue(job("run.fixer"));
        const first = await claimOne(store);
        assert.equal(
          await store.fail(first.lease, { error: "flaky", retry: true, followUps: [notice] }),
          true,
        );
        assert.deepEqual(
          (await queuedOf(store)).map((row) => row.kind),
          ["run.fixer"],
          "a retry posts no notice",
        );

        const second = await claimOne(store);
        const failed = { kind: "failed" as const, summary: "broken", reason: "handler-error" };
        assert.equal(
          await store.fail(second.lease, {
            error: "broken",
            retry: false,
            outcome: failed,
            followUps: [notice],
          }),
          true,
        );
        const row = await read(store, second.job.id);
        assert.equal(row.state, "failed");
        assert.deepEqual(row.outcome, failed);
        assert.deepEqual(
          (await queuedOf(store)).map((queued) => queued.kind),
          ["run.notice"],
        );

        // The lease is gone now: failing again enqueues nothing more.
        const extra = job("run.notice", {}, THREAD, ":again");
        assert.equal(
          await store.fail(second.lease, { error: "x", retry: false, followUps: [extra] }),
          false,
        );
        assert.equal((await queuedOf(store)).length, 1);
      }));

    it("fails with its notice as one write", () =>
      withStore(async ({ store }) => {
        const cleanup = job("run.cleanup-workspace", { keep: true }, OTHER_THREAD);
        await store.enqueue(cleanup);
        await store.enqueue(job("run.fixer"));
        const claimed = await store.claim({ workerId: WORKER_A, includeKinds: ["run.fixer"] });
        assert.ok(claimed !== null);
        const poisoned = { ...cleanup, payload: { [POISON_FIELD]: true } };
        await assert.rejects(
          store.fail(claimed.lease, { error: "broken", retry: false, followUps: [poisoned] }),
        );
        assert.equal((await read(store, claimed.job.id)).state, "claimed");
      }));

    it("supersedes a claimed job only while it matches the guard", () =>
      withStore(async ({ store }) => {
        await store.enqueue(job("run.fixer"));
        const first = await claimOne(store);
        assert.equal(await store.fail(first.lease, { error: "again", retry: true }), true);
        const second = await claimOne(store);
        const id = second.job.id;
        // A decision made on the earlier claim must not hit the later one.
        assert.equal(await store.supersede(id, "stale", { token: first.lease.token ?? "" }), false);
        assert.equal(await store.supersede(id, "stale", { attempt: first.lease.attempt }), false);
        assert.equal(await store.supersede(id, "stale", { workerId: WORKER_B }), false);
        assert.equal((await read(store, id)).state, "claimed");
        assert.equal(await store.heartbeat(second.lease), true);

        const guard = {
          token: second.lease.token ?? "",
          attempt: second.lease.attempt,
          workerId: second.lease.workerId,
        };
        assert.equal(await store.supersede(id, "newer-head", guard), true);
        assert.equal((await read(store, id)).outcome?.kind, "superseded");
        assert.equal(await store.heartbeat(second.lease), false, "the holder loses the lease");
        assert.equal(await store.supersede(id, "again"), false, "not claimed any more");
      }));

    it("clamps reported activity to between the claim and its own clock", () =>
      withStore(async (h) => {
        const { store } = h;
        await store.enqueue(job("run.fixer"));
        const claimed = await claimOne(store);
        const claimedAt = (await read(store, claimed.job.id)).claimedAt;
        assert.ok(claimedAt !== null);
        await h.advance(5_000);

        // A worker whose clock runs a year ahead cannot make a hung job look alive.
        const future = new Date(claimedAt.getTime() + 365 * 86_400_000);
        assert.equal(await store.heartbeat(claimed.lease, future), true);
        let row = await read(store, claimed.job.id);
        assert.ok(row.lastActivityAt !== null && row.heartbeatAt !== null);
        assert.ok(row.lastActivityAt.getTime() <= row.heartbeatAt.getTime());
        assert.ok(row.lastActivityAt.getTime() < future.getTime());
        const high = row.lastActivityAt.getTime();

        // Activity "before the claim" is raised to the claim time, and never moves backwards.
        assert.equal(await store.heartbeat(claimed.lease, new Date(0)), true);
        row = await read(store, claimed.job.id);
        assert.ok(row.lastActivityAt !== null);
        assert.ok(row.lastActivityAt.getTime() >= claimedAt.getTime());
        assert.ok(row.lastActivityAt.getTime() >= high);
      }));

    it("leaves activity untouched by a heartbeat that reports none", () =>
      withStore(async ({ store }) => {
        await store.enqueue(job("run.fixer"));
        const claimed = await claimOne(store);
        assert.equal(await store.heartbeat(claimed.lease), true);
        assert.equal((await read(store, claimed.job.id)).lastActivityAt, null);
      }));

    it("reaps a stale lease so its old holder can write nothing", () =>
      withStore(async (h) => {
        const { store } = h;
        await store.enqueue(job("run.fixer"));
        const stale = await claimOne(store);
        await h.advance(600_000);
        const reaped = await store.reap(120);
        assert.deepEqual(reaped.requeued, [stale.job.id]);
        const fresh = await claimOne(store, WORKER_B);
        assert.equal(
          await store.finish(stale.lease, { kind: "done", summary: "stale" }, [job("run.merge")]),
          false,
        );
        assert.deepEqual(await queuedOf(store), []);
        assert.equal(await store.finish(fresh.lease, { kind: "done", summary: "ok" }), true);
      }));

    it("reaps a lease whose worker still heartbeats but whose work went idle", () =>
      withStore(async (h) => {
        const { store } = h;
        await store.enqueue(job("run.fixer"));
        const hung = await claimOne(store);
        await h.advance(300_000);
        assert.equal(await store.heartbeat(hung.lease), true);
        // Alive by heartbeat: the stale test alone leaves it.
        assert.deepEqual((await store.reap(120)).requeued, []);
        assert.deepEqual((await store.reap(120, 600)).requeued, []);
        assert.deepEqual((await store.reap(120, 240)).requeued, [hung.job.id]);
      }));

    it("reaps dead holders by exact worker id, never by prefix", () =>
      withStore(async ({ store }) => {
        await store.enqueue(job("run.fixer", {}, "octo-org/widgets#1"));
        await store.enqueue(job("run.fixer", {}, "octo-org/widgets#2"));
        await store.enqueue(job("run.fixer", {}, "octo-org/widgets#3"));
        const dead = await claimOne(store, "web-1:5:g1");
        const neighbour = await claimOne(store, "web-10:5:g1");
        const alive = await claimOne(store, "web-1:6:g1");
        // "web-1" is a prefix of every holder and names none of them.
        assert.deepEqual((await store.reapDeadHolders(["web-1"], [])).requeued, []);
        const reaped = await store.reapDeadHolders(["web-1:5:g1", "web-1:6:g1"], ["web-1:6:g1"]);
        assert.deepEqual(reaped.requeued, [dead.job.id]);
        assert.equal((await read(store, neighbour.job.id)).state, "claimed");
        assert.equal((await read(store, alive.job.id)).state, "claimed");
      }));
  });
}

// The behavioural contract of the effect ledger, written once and run
// against Postgres and the in-memory fake.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { EffectNotSentError, neverLeft } from "../../../src/core/types.js";
import type { EffectLedger, JobStore, Lease } from "../../../src/core/types.js";

/** A ledger under test, the job store its lease fence reads, and control over time. */
export interface EffectHarness {
  readonly ledger: EffectLedger;
  readonly jobs: JobStore;
  /** Makes every stored time `seconds` older. */
  readonly age: (seconds: number) => Promise<void>;
}

const T1 = "octo-org/widgets#1";
const KIND = "notice";

async function claimLease(jobs: JobStore, n = 1): Promise<Lease> {
  const threadKey = `octo-org/widgets#${String(n)}`;
  await jobs.enqueue({
    kind: "run.merge",
    threadKey,
    dedupeKey: `${threadKey}:run.merge`,
    payload: {},
  });
  const claimed = await jobs.claim({ workerId: "host-a:1" });
  assert.ok(claimed);
  return claimed.lease;
}

/** Registers the suite. `make` returns an empty ledger; `staleSeconds` is its reservation timeout. */
export function effectLedgerSuite(
  name: string,
  make: () => Promise<EffectHarness>,
  staleSeconds: number,
): void {
  describe(`${name}: once`, () => {
    it("runs the write once and confirms it", async () => {
      const { ledger } = await make();
      let calls = 0;
      const write = (): Promise<string> => {
        calls += 1;
        return Promise.resolve("comment-1");
      };
      assert.deepEqual(await ledger.once(T1, KIND, "blocked:aaa", write), {
        ran: true,
        value: "comment-1",
      });
      assert.deepEqual(await ledger.once(T1, KIND, "blocked:aaa", write), {
        ran: false,
        state: "confirmed",
      });
      assert.equal(calls, 1);
      assert.equal(await ledger.has(T1, KIND, "blocked:aaa"), true);
      assert.equal(await ledger.has(T1, KIND, "blocked:bbb"), false);
      assert.equal(await ledger.has("octo-org/widgets#2", KIND, "blocked:aaa"), false);
    });

    it("says how old a row is by the clock that dated it", async () => {
      const { ledger, age } = await make();
      await ledger.record(T1, KIND, "blocked:aaa");
      await age(90);
      const row = await ledger.get(T1, KIND, "blocked:aaa");
      assert.ok(row);
      const seconds = (row.readAt.getTime() - row.updatedAt.getTime()) / 1_000;
      assert.ok(seconds >= 90 && seconds < 150, String(seconds));
    });

    it("runs the write once when many workers race for the same key", async () => {
      const { ledger } = await make();
      let calls = 0;
      const results = await Promise.all(
        Array.from({ length: 10 }, () =>
          ledger.once(T1, "merge", "aaa", async () => {
            calls += 1;
            await new Promise((resolve) => setTimeout(resolve, 5));
            return calls;
          }),
        ),
      );
      assert.equal(calls, 1);
      assert.equal(results.filter((result) => result.ran).length, 1);
    });

    it("keeps the effect attempted when the write throws, and does not run it again blind", async () => {
      const { ledger, age } = await make();
      let calls = 0;
      const write = (): Promise<never> => {
        calls += 1;
        return Promise.reject(new Error("socket hang up"));
      };
      await assert.rejects(ledger.once(T1, KIND, "k", write), /socket hang up/);
      assert.equal((await ledger.get(T1, KIND, "k"))?.state, "attempted");
      assert.equal(await ledger.has(T1, KIND, "k"), false);
      // The outcome is unknown: without a probe the write is not repeated.
      assert.deepEqual(await ledger.once(T1, KIND, "k", write), { ran: false, state: "attempted" });
      // However long ago: an attempted effect is never taken over.
      await age(staleSeconds * 10);
      assert.deepEqual(await ledger.once(T1, KIND, "k", write), { ran: false, state: "attempted" });
      assert.equal(calls, 1);
    });

    it("settles an attempted effect by reading: confirmed when the probe finds it", async () => {
      const { ledger } = await make();
      let calls = 0;
      const write = (): Promise<string> => {
        calls += 1;
        return calls === 1 ? Promise.reject(new Error("timeout")) : Promise.resolve("again");
      };
      await assert.rejects(ledger.once(T1, KIND, "k", write));
      const result = await ledger.once(T1, KIND, "k", write, {
        probe: () => Promise.resolve({ happened: true }),
      });
      assert.deepEqual(result, { ran: false, state: "confirmed" });
      assert.equal(calls, 1);
      assert.equal(await ledger.has(T1, KIND, "k"), true);
    });

    it("runs the write again only after the probe proved it did not happen", async () => {
      const { ledger } = await make();
      let calls = 0;
      const write = (): Promise<string> => {
        calls += 1;
        return calls === 1 ? Promise.reject(new Error("timeout")) : Promise.resolve("second");
      };
      await assert.rejects(ledger.once(T1, KIND, "k", write));
      const result = await ledger.once(T1, KIND, "k", write, {
        probe: () => Promise.resolve({ happened: false }),
      });
      assert.deepEqual(result, { ran: true, value: "second" });
      assert.equal(calls, 2);
      assert.equal(await ledger.has(T1, KIND, "k"), true);
    });

    it("leaves the effect attempted when the probe itself fails", async () => {
      const { ledger } = await make();
      await assert.rejects(ledger.once(T1, KIND, "k", () => Promise.reject(new Error("x"))));
      await assert.rejects(
        ledger.once(T1, KIND, "k", () => Promise.resolve(1), {
          probe: () => Promise.reject(new Error("read failed")),
        }),
        /read failed/,
      );
      assert.equal((await ledger.get(T1, KIND, "k"))?.state, "attempted");
    });

    it("releases the key only when the write says nothing was sent", async () => {
      const { ledger } = await make();
      await assert.rejects(
        ledger.once(T1, KIND, "k", () => Promise.reject(new EffectNotSentError("refused locally"))),
        EffectNotSentError,
      );
      assert.equal(await ledger.get(T1, KIND, "k"), null);
      assert.deepEqual(await ledger.once(T1, KIND, "k", () => Promise.resolve(7)), {
        ran: true,
        value: 7,
      });
    });

    it("does not start the write when the caller's lease is lost", async () => {
      const { ledger, jobs } = await make();
      const lease = await claimLease(jobs);
      let calls = 0;
      const write = (): Promise<number> => {
        calls += 1;
        return Promise.resolve(calls);
      };
      assert.deepEqual(await ledger.once(T1, KIND, "held", write, { lease }), {
        ran: true,
        value: 1,
      });

      assert.equal(await jobs.supersede(lease.jobId, "head-moved"), true);
      assert.deepEqual(await ledger.once(T1, KIND, "lost", write, { lease }), {
        ran: false,
        leaseLost: true,
      });
      assert.equal(calls, 1);
      // Nothing was sent, so the key is free for the job's successor.
      assert.equal(await ledger.get(T1, KIND, "lost"), null);
      assert.deepEqual(
        await ledger.once(T1, KIND, "lost", write, { lease: { ...lease, token: "forged" } }),
        { ran: false, leaseLost: true },
      );
      assert.equal(calls, 1);
    });

    it("binds an effect to a head and clears that head's effects on request", async () => {
      const { ledger } = await make();
      const ok = (): Promise<number> => Promise.resolve(1);
      await ledger.once(T1, KIND, "blocked:aaa", ok, { head: "aaa" });
      await ledger.once(T1, KIND, "budget:aaa", ok, { head: "aaa" });
      await ledger.once(T1, KIND, "blocked:bbb", ok, { head: "bbb" });
      await ledger.once(T1, "merge", "aaa", ok, { head: "aaa" });
      assert.equal((await ledger.get(T1, KIND, "blocked:aaa"))?.head, "aaa");
      assert.equal(await ledger.clearHead(T1, KIND, "aaa"), 2);
      assert.equal(await ledger.clearHead(T1, KIND, "aaa"), 0);
      assert.equal(await ledger.has(T1, KIND, "blocked:aaa"), false);
      assert.equal(await ledger.has(T1, KIND, "blocked:bbb"), true);
      assert.equal(await ledger.has(T1, "merge", "aaa"), true);
      // A cleared notice can be posted again.
      assert.equal((await ledger.once(T1, KIND, "blocked:aaa", ok, { head: "aaa" })).ran, true);
    });
  });

  describe(`${name}: ledger steps`, () => {
    it("moves only forward: reserved, attempted, confirmed", async () => {
      const { ledger } = await make();
      assert.deepEqual(await ledger.reserve(T1, KIND, "k", "aaa"), { reserved: true });
      const second = await ledger.reserve(T1, KIND, "k");
      assert.equal(second.reserved, false);
      assert.equal(!second.reserved && second.existing.state, "reserved");
      assert.equal(!second.reserved && second.existing.head, "aaa");

      assert.equal(await ledger.markAttempted(T1, KIND, "k"), true);
      assert.equal(await ledger.markAttempted(T1, KIND, "k"), false);
      assert.equal(await ledger.markAttempted(T1, KIND, "never-reserved"), false);
      // An attempted effect is not released unless a read proved it absent.
      assert.equal(await ledger.release(T1, KIND, "k"), false);
      assert.equal((await ledger.get(T1, KIND, "k"))?.state, "attempted");

      await ledger.confirm(T1, KIND, "k", { commentId: "c-1" });
      await ledger.confirm(T1, KIND, "k");
      const confirmed = await ledger.get(T1, KIND, "k");
      assert.equal(confirmed?.state, "confirmed");
      assert.deepEqual(confirmed.detail, { commentId: "c-1" });
      assert.equal(await ledger.release(T1, KIND, "k", true), false);
      assert.equal(await ledger.markAttempted(T1, KIND, "k"), false);
      assert.equal(await ledger.has(T1, KIND, "k"), true);
    });

    it("releases a reservation, and an attempted effect only when proven absent", async () => {
      const { ledger } = await make();
      await ledger.reserve(T1, KIND, "a");
      assert.equal(await ledger.release(T1, KIND, "a"), true);
      assert.equal(await ledger.release(T1, KIND, "a"), false);
      await ledger.reserve(T1, KIND, "b");
      await ledger.markAttempted(T1, KIND, "b");
      assert.equal(await ledger.release(T1, KIND, "b", true), true);
      assert.deepEqual(await ledger.reserve(T1, KIND, "b"), { reserved: true });
    });

    it("marks an attempt only while the lease still holds", async () => {
      const { ledger, jobs } = await make();
      const lease = await claimLease(jobs);
      await ledger.reserve(T1, KIND, "a");
      assert.equal(await ledger.markAttempted(T1, KIND, "a", { ...lease, token: "forged" }), false);
      assert.equal(
        await ledger.markAttempted(T1, KIND, "a", {
          jobId: lease.jobId,
          workerId: lease.workerId,
          attempt: lease.attempt,
        }),
        false,
      );
      assert.equal(await ledger.markAttempted(T1, KIND, "a", lease), true);
      await ledger.reserve(T1, KIND, "b");
      assert.equal(await jobs.finish(lease, { kind: "done", summary: "ok" }), true);
      assert.equal(await ledger.markAttempted(T1, KIND, "b", lease), false);
      assert.equal((await ledger.get(T1, KIND, "b"))?.state, "reserved");
    });

    it("takes back an attempt under a lease only while that lease still holds", async () => {
      const { ledger, jobs } = await make();
      const lease = await claimLease(jobs);
      for (const key of ["a", "b"]) {
        await ledger.reserve(T1, KIND, key);
        assert.equal(await ledger.markAttempted(T1, KIND, key, lease), true);
      }
      const forged = { ...lease, token: "forged" };
      assert.equal(await ledger.release(T1, KIND, "a", true, forged), false);
      assert.equal(await ledger.release(T1, KIND, "a", false, lease), false);
      assert.equal(await ledger.release(T1, KIND, "a", true, lease), true);
      assert.equal(await ledger.get(T1, KIND, "a"), null);
      assert.equal(await jobs.finish(lease, { kind: "done", summary: "ok" }), true);
      assert.equal(await ledger.release(T1, KIND, "b", true, lease), false);
      assert.equal((await ledger.get(T1, KIND, "b"))?.state, "attempted");
    });

    it("tells an attempt that never left from one that did, and from one that does not say", async () => {
      const { ledger, jobs } = await make();
      const lease = await claimLease(jobs);
      for (const key of ["stayed", "left", "old"]) {
        await ledger.reserve(T1, KIND, key);
        assert.equal(await ledger.markLeaving(T1, KIND, key, lease), false, "not attempted yet");
        assert.equal(await ledger.markAttempted(T1, KIND, key, lease, key !== "old"), true);
      }
      const forged = { ...lease, token: "forged" };
      assert.equal(await ledger.markLeaving(T1, KIND, "stayed", forged), false);
      assert.equal(await ledger.markLeaving(T1, KIND, "left", lease), true);
      assert.equal(await ledger.markLeaving(T1, KIND, "left", lease), true, "sent once more");
      const rows = await Promise.all(["stayed", "left", "old"].map((k) => ledger.get(T1, KIND, k)));
      assert.deepEqual(rows.map(neverLeft), [true, false, false]);
      assert.equal(await jobs.finish(lease, { kind: "done", summary: "ok" }), true);
      assert.equal(await ledger.takeBackNeverLeft(T1, KIND, "stayed", lease), false, "a stale job");
      const next = await claimLease(jobs);
      assert.equal(await ledger.takeBackNeverLeft(T1, KIND, "stayed", next), true);
      assert.equal(await ledger.takeBackNeverLeft(T1, KIND, "left", next), false);
      assert.equal(await ledger.takeBackNeverLeft(T1, KIND, "old", next), false);
      assert.equal(await ledger.get(T1, KIND, "stayed"), null);
    });

    it("takes over a reservation abandoned before anything was sent, never an attempted one", async () => {
      const { ledger, age } = await make();
      await ledger.reserve(T1, KIND, "dead", "aaa");
      await ledger.reserve(T1, KIND, "unknown");
      await ledger.markAttempted(T1, KIND, "unknown");
      await age(staleSeconds - 60);
      assert.equal((await ledger.reserve(T1, KIND, "dead")).reserved, false);
      await age(120);
      assert.deepEqual(await ledger.reserve(T1, KIND, "dead", "bbb"), { reserved: true });
      assert.equal((await ledger.get(T1, KIND, "dead"))?.head, "bbb");
      // The takeover refreshed the reservation: it is not stale again at once.
      assert.equal((await ledger.reserve(T1, KIND, "dead")).reserved, false);
      const unknown = await ledger.reserve(T1, KIND, "unknown");
      assert.equal(!unknown.reserved && unknown.existing.state, "attempted");
    });

    it("lists the effects of one kind, of a thread or by key in any thread", async () => {
      const { ledger } = await make();
      const T2 = "octo-org/widgets#2";
      await ledger.record(T1, KIND, "a", { n: 1 });
      await ledger.record(T1, KIND, "b");
      await ledger.record(T1, "other", "a");
      await ledger.reserve(T2, KIND, "a");
      const names = async (where: Parameters<EffectLedger["list"]>[1]): Promise<string[]> =>
        (await ledger.list(KIND, where)).map((row) => `${row.threadKey} ${row.key}`).sort();
      assert.deepEqual(await names({ threadKey: T1 }), [`${T1} a`, `${T1} b`]);
      assert.deepEqual(await names({ keys: ["a", "missing"] }), [`${T1} a`, `${T2} a`]);
      assert.deepEqual(await names({ keys: [] }), []);
      const [first] = await ledger.list(KIND, { threadKey: T2 });
      assert.equal(first?.state, "reserved");
    });

    it("records an effect that happened elsewhere, once", async () => {
      const { ledger } = await make();
      assert.equal(await ledger.record(T1, KIND, "imported", { from: "marker" }), true);
      assert.equal(await ledger.record(T1, KIND, "imported"), false);
      assert.deepEqual((await ledger.get(T1, KIND, "imported"))?.detail, { from: "marker" });
      // Recording settles an effect whose outcome was unknown.
      await ledger.reserve(T1, KIND, "unknown");
      await ledger.markAttempted(T1, KIND, "unknown");
      assert.equal(await ledger.record(T1, KIND, "unknown"), true);
      assert.equal(await ledger.has(T1, KIND, "unknown"), true);
      assert.deepEqual(await ledger.once(T1, KIND, "unknown", () => Promise.resolve(1)), {
        ran: false,
        state: "confirmed",
      });
    });
  });
}

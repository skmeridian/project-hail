// `JobStore.enqueueIfIdle`, written once and run against the Postgres store and the in-memory fake.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { EffectLedger, JobKind, JobStore, NewJob } from "../../../src/core/types.js";

const T1 = "octo-org/widgets#1";
const T2 = "octo-org/widgets#2";
const DONE = { kind: "done", summary: "ok" } as const;
const job = (threadKey: string, kind: JobKind): NewJob => ({
  ...{ kind, threadKey, dedupeKey: `${threadKey}:${kind}`, payload: {} },
});

/** Registers the cases under `name`. `make` builds an empty store and the ledger it stores facts in. */
export function enqueueIfIdleSuite(
  name: string,
  make: () => Promise<{ readonly store: JobStore; readonly effects: Pick<EffectLedger, "get"> }>,
): void {
  describe(`${name}: enqueueIfIdle`, () => {
    it("enqueues on an idle thread only while nothing happened there since the caller looked", async () => {
      const { store } = await make();
      const seen = async () => (await store.list({ threadKey: T1 })).map(({ id }) => id);
      const plan = job(T1, "pr.synchronize");
      const run = async (kind: JobKind): Promise<void> => {
        const claimed = await store.claim({ workerId: "host-a:1", includeKinds: [kind] });
        assert.ok(claimed);
        assert.equal(await store.enqueueIfIdle(plan, await seen()), false, "one is claimed");
        await store.finish(claimed.lease, DONE);
      };
      await store.enqueue(job(T2, "run.merge"));
      assert.equal(
        await store.enqueueIfIdle(plan, await seen()),
        true,
        "another thread is no matter",
      );
      assert.equal(await store.enqueueIfIdle(plan, await seen()), false, "one is queued");
      assert.equal(await store.enqueueIfIdle(job(T1, "comment"), await seen()), false, "any kind");
      await run("pr.synchronize");

      const before = await seen();
      assert.equal(await store.enqueueIfIdle(plan, []), false, "one the caller did not see");
      await store.enqueue(job(T1, "comment"));
      await run("comment");
      assert.equal(
        await store.enqueueIfIdle(plan, before),
        false,
        "one was queued, claimed and finished in between",
      );
      const [newest] = await seen();
      assert.ok(newest);
      // An older id can become visible after a newer one: it counts all the same.
      assert.equal(await store.enqueueIfIdle(plan, [newest]), false, "an older one was not seen");
      assert.equal((await store.list({ threadKey: T1, states: ["queued"] })).length, 0);
      assert.equal(await store.enqueueIfIdle(plan, await seen()), true);
    });

    it("stores the fact with the job or not at all, and keeps the first one", async () => {
      const { store, effects } = await make();
      const fact = (n: number) => ({
        kind: "test.plan",
        key: "aaa111",
        head: "aaa111",
        detail: { n },
      });
      const row = () => effects.get(T1, "test.plan", "aaa111");
      const busy = await store.enqueue(job(T1, "comment"));
      assert.equal(
        await store.enqueueIfIdle(job(T1, "pr.synchronize"), [busy.jobId], fact(1)),
        false,
      );
      assert.equal(await row(), null, "refused: neither is there");
      await store.supersedeQueued(T1, "test");
      const seen = async () => (await store.list({ threadKey: T1 })).map(({ id }) => id);
      for (const n of [2, 3]) {
        assert.equal(
          await store.enqueueIfIdle(job(T1, "pr.synchronize"), await seen(), fact(n)),
          true,
        );
        await store.supersedeQueued(T1, "test");
      }
      const { state, head, detail } = (await row()) ?? {};
      assert.deepEqual([state, head, detail], ["confirmed", "aaa111", { n: 2 }]);
    });
  });
}

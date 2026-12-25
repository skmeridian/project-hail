// Behavioural contracts of the thread, runtime configuration and retry budget
// stores, written once and run against Postgres and the in-memory fakes.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { RetryBudgetStoreExt } from "../../../src/core/retryBudgetStore.js";
import type { ThreadStoreExt } from "../../../src/core/threads.js";
import type { RuntimeConfigStore } from "../../../src/core/types.js";

const T1 = "octo-org/widgets#1";
const T2 = "octo-org/widgets#2";
const T3 = "octo-org/gadgets#7";

/** Registers the thread store suite. `make` returns an empty store. */
export function threadStoreSuite(name: string, make: () => Promise<ThreadStoreExt>): void {
  describe(`${name}: threads`, () => {
    it("creates a thread once and returns the stored row afterwards", async () => {
      const store = await make();
      assert.equal(await store.get(T1), null);
      const created = await store.ensure(T1, "octo-org/widgets", 1);
      assert.deepEqual(
        { ...created, updatedAt: null },
        {
          threadKey: T1,
          repo: "octo-org/widgets",
          pr: 1,
          cycle: 0,
          phase: "idle",
          headSha: null,
          repoId: null,
          updatedAt: null,
        },
      );
      await store.beginCycle(T1, 0);
      const again = await store.ensure(T1, "octo-org/other", 99);
      assert.equal(again.repo, "octo-org/widgets");
      assert.equal(again.pr, 1);
      assert.equal(again.cycle, 1);
    });

    it("creates one row when many callers ensure the same thread at once", async () => {
      const store = await make();
      const rows = await Promise.all(
        Array.from({ length: 8 }, () => store.ensure(T1, "octo-org/widgets", 1)),
      );
      assert.ok(rows.every((row) => row.threadKey === T1 && row.cycle === 0));
      assert.equal((await store.list()).length, 1);
    });

    it("begins a cycle only from the expected cycle", async () => {
      const store = await make();
      await store.ensure(T1, "octo-org/widgets", 1);
      assert.equal(await store.beginCycle(T1, 0), 1);
      assert.equal(await store.beginCycle(T1, 0), null);
      assert.equal(await store.beginCycle(T1, 1), 2);
      assert.equal(await store.beginCycle("octo-org/widgets#404", 0), null);
      assert.equal((await store.get(T1))?.cycle, 2);
    });

    it("lets exactly one of several concurrent callers begin the same cycle", async () => {
      const store = await make();
      await store.ensure(T1, "octo-org/widgets", 1);
      const results = await Promise.all(Array.from({ length: 8 }, () => store.beginCycle(T1, 0)));
      assert.equal(results.filter((cycle) => cycle === 1).length, 1);
      assert.equal(results.filter((cycle) => cycle === null).length, 7);
      assert.equal((await store.get(T1))?.cycle, 1);
    });

    it("hands a round back only while the cycle is unchanged", async () => {
      const store = await make();
      await store.ensure(T1, "octo-org/widgets", 1);
      assert.equal(await store.handBackCycle(T1, 0), false);
      assert.equal(await store.beginCycle(T1, 0), 1);
      assert.equal(await store.handBackCycle(T1, 2), false);
      assert.equal(await store.handBackCycle(T1, 1), true);
      assert.equal(await store.handBackCycle(T1, 1), false);
      assert.equal((await store.get(T1))?.cycle, 0);
    });

    it("moves the head only from the head the caller read", async () => {
      const store = await make();
      await store.ensure(T1, "octo-org/widgets", 1);
      assert.equal(await store.setHead("octo-org/widgets#404", "aaa", null), false);
      assert.equal(await store.setHead(T1, "aaa", "zzz"), false);
      assert.equal(await store.setHead(T1, "aaa", null), true);
      // Two workers read "aaa"; only the first write from it applies.
      assert.equal(await store.setHead(T1, "bbb", "aaa"), true);
      assert.equal(await store.setHead(T1, "ccc", "aaa"), false);
      // A late writer cannot move the record backwards.
      assert.equal(await store.setHead(T1, "aaa", null), false);
      assert.equal((await store.get(T1))?.headSha, "bbb");
    });

    it("recognises a renamed repository by its id and keeps one thread", async () => {
      const store = await make();
      const before = await store.ensure("octo-org/widgets#7", "octo-org/widgets", 7, "repo-42");
      assert.equal(before.repoId, "repo-42");
      assert.equal(await store.beginCycle("octo-org/widgets#7", 0), 1);
      assert.equal(await store.setHead("octo-org/widgets#7", "aaa", null), true);

      const after = await store.ensure("octo-org/gizmos#7", "octo-org/gizmos", 7, "repo-42");
      assert.equal(after.threadKey, "octo-org/gizmos#7");
      assert.equal(after.repo, "octo-org/gizmos");
      assert.equal(after.cycle, 1);
      assert.equal(after.headSha, "aaa");
      assert.equal(await store.get("octo-org/widgets#7"), null);
      assert.equal((await store.list()).length, 1);

      // Another pull request, another repository id and another forge are other threads.
      await store.ensure("octo-org/gizmos#8", "octo-org/gizmos", 8, "repo-42");
      await store.ensure("octo-org/other#7", "octo-org/other", 7, "repo-43");
      await store.ensure("octo-org/gizmos#7@forge-b", "octo-org/gizmos", 7, "repo-42");
      assert.equal((await store.list()).length, 4);
      assert.equal((await store.get("octo-org/gizmos#7"))?.cycle, 1);
    });

    it("lets a thread created without a repository id learn it later", async () => {
      const store = await make();
      await store.ensure(T1, "octo-org/widgets", 1);
      assert.equal((await store.ensure(T1, "octo-org/widgets", 1, "repo-42")).repoId, "repo-42");
      const renamed = await store.ensure("octo-org/gizmos#1", "octo-org/gizmos", 1, "repo-42");
      assert.equal(renamed.threadKey, "octo-org/gizmos#1");
      assert.equal(await store.get(T1), null);
    });

    it("sets the phase only while the guard matches", async () => {
      const store = await make();
      await store.ensure(T1, "octo-org/widgets", 1);
      assert.equal(await store.setPhase("octo-org/widgets#404", "fixing"), false);
      assert.equal(await store.setPhase(T1, "fixing"), true);
      assert.equal(await store.setPhase(T1, "blocked", { headSha: "aaa" }), false);
      assert.equal(await store.setHead(T1, "aaa", null), true);
      assert.equal(await store.setPhase(T1, "internal-review", { cycle: 0, headSha: "aaa" }), true);
      assert.equal(await store.setPhase(T1, "done", { cycle: 1 }), false);
      assert.equal(await store.setPhase(T1, "done", { cycle: 0, headSha: "bbb" }), false);
      const thread = await store.get(T1);
      assert.equal(thread?.phase, "internal-review");
      assert.equal(thread.headSha, "aaa");
    });

    it("lists most recently updated first, filtered by repository and phase", async () => {
      const store = await make();
      await store.ensure(T1, "octo-org/widgets", 1);
      await store.ensure(T2, "octo-org/widgets", 2);
      await store.ensure(T3, "octo-org/gadgets", 7);
      await store.setPhase(T1, "blocked");
      assert.equal((await store.list())[0]?.threadKey, T1);
      assert.deepEqual(
        (await store.list({ repo: "octo-org/widgets" })).map((t) => t.threadKey).sort(),
        [T1, T2],
      );
      assert.deepEqual(
        (await store.list({ phases: ["blocked", "done"] })).map((t) => t.threadKey),
        [T1],
      );
      assert.equal((await store.list({ limit: 2 })).length, 2);
    });
  });
}

/** Registers the runtime configuration suite. `make` returns an empty store. */
export function runtimeConfigSuite(name: string, make: () => Promise<RuntimeConfigStore>): void {
  describe(`${name}: runtime configuration`, () => {
    it("sets, reads and clears keys of any JSON type", async () => {
      const store = await make();
      assert.equal(await store.get("worker.paused"), null);
      await store.set("worker.paused", true, "alice");
      await store.set("worker.concurrency", { short: 4, long: 1 }, "alice");
      await store.set("runners.order", ["a", "b"], "bob");
      await store.set("note", "plain text", "bob");
      await store.set("zero", 0, "bob");
      assert.equal(await store.get("worker.paused"), true);
      assert.equal(await store.get("zero"), 0);
      assert.deepEqual(await store.getAll(), {
        note: "plain text",
        "runners.order": ["a", "b"],
        "worker.concurrency": { short: 4, long: 1 },
        "worker.paused": true,
        zero: 0,
      });
      assert.equal(await store.clear("worker.paused", "bob"), true);
      assert.equal(await store.clear("worker.paused", "bob"), false);
      assert.equal(await store.get("worker.paused"), null);
    });

    it("writes one audit row per change, newest first, with old and new values", async () => {
      const store = await make();
      await store.set("kill-switch", false, "alice");
      await store.set("kill-switch", true, "bob");
      await store.set("other", 1, "alice");
      await store.clear("kill-switch", "alice");
      assert.equal(await store.clear("never-set", "alice"), false);

      const trail = await store.audit("kill-switch");
      assert.deepEqual(
        trail.map((row) => [row.actor, row.oldValue, row.newValue]),
        [
          ["alice", true, null],
          ["bob", false, true],
          ["alice", null, false],
        ],
      );
      assert.ok(trail.every((row) => row.key === "kill-switch" && row.at instanceof Date));
      assert.equal((await store.audit()).length, 4);
      assert.equal((await store.audit(undefined, 2)).length, 2);
    });

    it("treats setting null as clearing, and audits it as a clear", async () => {
      const store = await make();
      await store.set("dry-run", true, "alice");
      await store.set("dry-run", null, "bob");
      assert.equal(await store.get("dry-run"), null);
      assert.deepEqual(await store.getAll(), {});
      const [latest] = await store.audit("dry-run");
      assert.deepEqual([latest?.actor, latest?.oldValue, latest?.newValue], ["bob", true, null]);
    });
  });
}

/** Registers the retry budget suite. `make` returns an empty store. */
export function retryBudgetSuite(name: string, make: () => Promise<RetryBudgetStoreExt>): void {
  describe(`${name}: retry budget`, () => {
    const scope = { threadKey: T1, head: "aaa", step: "run.fixer" };

    it("counts per thread, head, step and counter", async () => {
      const store = await make();
      assert.equal(await store.peek(scope, "attempt"), 0);
      assert.equal(await store.spend(scope, "attempt"), 1);
      assert.equal(await store.spend(scope, "attempt"), 2);
      assert.equal(await store.spend(scope, "not-now"), 1);
      // A new head is a new budget; so is another step or another thread.
      assert.equal(await store.spend({ ...scope, head: "bbb" }, "attempt"), 1);
      assert.equal(await store.spend({ ...scope, step: "run.merge" }, "attempt"), 1);
      assert.equal(await store.spend({ ...scope, threadKey: T2 }, "attempt"), 1);
      assert.equal(await store.spend({ ...scope, head: "" }, "attempt"), 1);
      assert.equal(await store.peek(scope, "attempt"), 2);
    });

    it("never gives two concurrent callers the same value", async () => {
      const store = await make();
      const values = await Promise.all(
        Array.from({ length: 12 }, () => store.spend(scope, "attempt")),
      );
      assert.deepEqual(
        [...values].sort((a, b) => a - b),
        Array.from({ length: 12 }, (_, n) => n + 1),
      );
    });

    it("resets one thread at one head and nothing else", async () => {
      const store = await make();
      await store.spend(scope, "attempt");
      await store.spend(scope, "not-now");
      await store.spend({ ...scope, step: "run.merge" }, "attempt");
      await store.spend({ ...scope, head: "bbb" }, "attempt");
      await store.spend({ ...scope, threadKey: T2 }, "attempt");
      assert.equal(await store.reset(T1, "aaa"), 3);
      assert.equal(await store.reset(T1, "aaa"), 0);
      assert.equal(await store.peek(scope, "attempt"), 0);
      assert.equal(await store.peek({ ...scope, head: "bbb" }, "attempt"), 1);
      assert.equal(await store.peek({ ...scope, threadKey: T2 }, "attempt"), 1);
    });
  });
}

// The behavioural contract of the wait store, written once and run against
// Postgres and the in-memory fake.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { JobStore, WaitStore } from "../../../src/core/types.js";

/** A wait store under test and the queue its follow-up jobs land in. */
export interface WaitHarness {
  readonly waits: WaitStore;
  readonly jobs: JobStore;
  /** The store's current time. */
  readonly now: () => Date;
}

const T1 = "octo-org/widgets#1";
const T2 = "octo-org/widgets#2";

/** The follow-up of a wait whose test is about something else. */
const RESUME = { followUp: { kind: "run.merge", payload: {} } } as const;

/** Registers the suite. `make` returns empty stores; `defaultExpirySeconds` is the store's default. */
export function waitStoreSuite(
  name: string,
  make: () => Promise<WaitHarness>,
  defaultExpirySeconds: number,
): void {
  describe(`${name}: waits`, () => {
    it("parks a thread once per head and reason and refreshes on a repeat", async () => {
      const { waits, now } = await make();
      const until = new Date(now().getTime() + 600_000);
      await waits.wait(T1, "aaa", "checks-pending", ["checks"], until, RESUME);
      await waits.wait(T1, "aaa", "checks-pending", ["checks", "push"], until, {
        onExpiry: "notice",
      });
      await waits.wait(T1, "aaa", "human-ruling", ["ruling", "command"], until, RESUME);
      await waits.wait(T2, "ccc", "checks-pending", ["checks"], until, RESUME);
      const listed = await waits.list(T1);
      assert.equal(listed.length, 2);
      const checks = listed.find((wait) => wait.reason === "checks-pending");
      assert.deepEqual(checks?.resumeOn, ["checks", "push"]);
      assert.equal(checks.onExpiry, "notice");
      assert.equal(checks.head, "aaa");
      assert.equal(checks.expiresAt?.getTime(), until.getTime());
      assert.equal(checks.followUp, undefined);
    });

    it("refuses a wait that would end in nothing, and stores none", async () => {
      const { waits, now } = await make();
      const until = new Date(now().getTime() + 600_000);
      const refused = { name: "TypeError", message: /names no follow-up job/u };
      await assert.rejects(waits.wait(T1, "aaa", "checks-pending", ["checks"], until), refused);
      await assert.rejects(
        waits.wait(T1, "aaa", "checks-pending", ["checks"], until, { onExpiry: "resume" }),
        refused,
      );
      assert.deepEqual(await waits.list(T1), []);
      await waits.wait(T1, "aaa", "human-ruling", ["ruling"], until, { onExpiry: "notice" });
      assert.equal((await waits.list(T1)).length, 1);
    });

    it("gives every wait an expiry even when the caller names none", async () => {
      const { waits, now } = await make();
      const before = now().getTime();
      await waits.wait(T1, "aaa", "runner-paused", ["runner-resumed"], undefined, RESUME);
      const [wait] = await waits.list(T1);
      assert.ok(wait?.expiresAt, "a wait without an expiry could strand its thread");
      const offset = wait.expiresAt.getTime() - before;
      assert.ok(Math.abs(offset - defaultExpirySeconds * 1000) < 60_000);
      assert.equal(wait.onExpiry, "resume");
    });

    it("resumes only the waits that listen for the trigger and enqueues their follow-ups", async () => {
      const { waits, jobs, now } = await make();
      const until = new Date(now().getTime() + 600_000);
      await waits.wait(T1, "aaa", "checks-pending", ["checks", "push"], until, {
        followUp: { kind: "run.merge", payload: { headSha: "aaa" } },
      });
      await waits.wait(T1, "aaa", "human-ruling", ["ruling"], until, {
        followUp: { kind: "run.fixer", payload: {} },
      });
      await waits.wait(T2, "ccc", "checks-pending", ["checks"], until, {
        followUp: { kind: "run.merge", payload: {} },
      });

      const resumed = await waits.resume(T1, "checks", "aaa");
      assert.deepEqual(
        resumed.map((wait) => wait.reason),
        ["checks-pending"],
      );
      assert.deepEqual(resumed[0]?.followUp, { kind: "run.merge", payload: { headSha: "aaa" } });
      assert.deepEqual(await waits.resume(T1, "checks", "aaa"), []);
      assert.equal((await waits.list(T1)).length, 1);
      assert.equal((await waits.list(T2)).length, 1);

      const queued = await jobs.list({ states: ["queued"] });
      assert.equal(queued.length, 1);
      assert.equal(queued[0]?.kind, "run.merge");
      assert.equal(queued[0].threadKey, T1);
      assert.equal(queued[0].dedupeKey, `${T1}:run.merge`);
      assert.deepEqual(queued[0].payload, { headSha: "aaa" });
    });

    it("uses the follow-up's own dedupe key and merges onto a queued twin", async () => {
      const { waits, jobs, now } = await make();
      const until = new Date(now().getTime() + 600_000);
      const dedupeKey = `${T1}:run.merge:after-checks`;
      await jobs.enqueue({
        kind: "run.merge",
        threadKey: T1,
        dedupeKey,
        payload: { mode: "queue" },
      });
      await waits.wait(T1, "aaa", "checks-pending", ["checks"], until, {
        followUp: { kind: "run.merge", payload: { headSha: "aaa" }, dedupeKey },
      });
      await waits.resume(T1, "checks", "aaa");
      const queued = await jobs.list({ states: ["queued"] });
      assert.equal(queued.length, 1);
      assert.deepEqual(queued[0]?.payload, { mode: "queue", headSha: "aaa" });
    });

    it("drops a wait decided on an old head instead of resuming it on the new one", async () => {
      const { waits, jobs, now } = await make();
      const until = new Date(now().getTime() + 600_000);
      await waits.wait(T1, "aaa", "checks-pending", ["checks"], until, {
        followUp: { kind: "run.merge", payload: { headSha: "aaa" } },
      });
      await waits.wait(T1, "bbb", "checks-pending", ["checks"], until, {
        followUp: { kind: "run.merge", payload: { headSha: "bbb" }, dedupeKey: `${T1}:merge:bbb` },
      });
      await waits.wait(T1, "aaa", "human-ruling", ["ruling"], until, RESUME);

      const resumed = await waits.resume(T1, "checks", "bbb");
      assert.deepEqual(
        resumed.map((wait) => wait.head),
        ["bbb"],
      );
      // The stale wait is gone too, and its follow-up was never enqueued.
      assert.deepEqual(
        (await waits.list(T1)).map((wait) => wait.reason),
        ["human-ruling"],
      );
      const queued = await jobs.list({ states: ["queued"] });
      assert.deepEqual(
        queued.map((job) => job.payload),
        [{ headSha: "bbb" }],
      );
    });

    it("hands each wait to exactly one of several concurrent resumers", async () => {
      const { waits, jobs, now } = await make();
      const until = new Date(now().getTime() + 600_000);
      for (const reason of ["a", "b", "c"]) {
        await waits.wait(T1, "aaa", reason, ["push"], until, {
          followUp: { kind: "run.internal-review", payload: {} },
        });
      }
      const results = await Promise.all(
        Array.from({ length: 6 }, () => waits.resume(T1, "push", "aaa")),
      );
      assert.deepEqual(
        results
          .flat()
          .map((wait) => wait.reason)
          .sort(),
        ["a", "b", "c"],
      );
      assert.equal((await jobs.list({ states: ["queued"] })).length, 1);
    });

    it("takes expired waits in bounded batches, oldest first", async () => {
      const { waits, now } = await make();
      const base = now().getTime();
      await waits.wait(T1, "aaa", "second", ["checks"], new Date(base - 1_000), RESUME);
      await waits.wait(T1, "aaa", "first", ["checks"], new Date(base - 5_000), RESUME);
      await waits.wait(T1, "aaa", "third", ["checks"], new Date(base - 500), RESUME);
      await waits.wait(T1, "aaa", "later", ["checks"], new Date(base + 600_000), RESUME);
      const at = new Date(base);
      assert.deepEqual(
        (await waits.takeExpired(at, 2)).map((wait) => wait.reason),
        ["first", "second"],
      );
      assert.deepEqual(
        (await waits.takeExpired(at, 10)).map((wait) => wait.reason),
        ["third"],
      );
      assert.deepEqual(await waits.takeExpired(at, 10), []);
      assert.deepEqual(
        (await waits.list(T1)).map((wait) => wait.reason),
        ["later"],
      );
    });

    it("on expiry enqueues the follow-up of a resume wait and the notice job of a notice wait", async () => {
      const { waits, jobs, now } = await make();
      const past = new Date(now().getTime() - 1_000);
      await waits.wait(T1, "aaa", "checks-pending", ["checks"], past, {
        onExpiry: "resume",
        followUp: { kind: "run.merge", payload: { why: "expired" } },
      });
      await waits.wait(T2, "ccc", "human-ruling", ["ruling"], past, {
        onExpiry: "notice",
        followUp: { kind: "run.fixer", payload: {} },
      });
      const expired = await waits.takeExpired(now(), 10);
      assert.deepEqual(expired.map((wait) => wait.onExpiry).sort(), ["notice", "resume"]);
      const queued = await jobs.list({ states: ["queued"] });
      assert.deepEqual(queued.map((job) => [job.threadKey, job.kind]).sort(), [
        [T1, "run.merge"],
        [T2, "run.notice"],
      ]);
      // The notice job says which wait ran out, at which head; the wait's own follow-up is not run.
      const notice = queued.find((job) => job.kind === "run.notice");
      assert.deepEqual(notice?.payload, {
        notice: "wait-expired",
        reason: "human-ruling",
        headSha: "ccc",
        detail: 'The wait "human-ruling" ran out before anything it was waiting for happened.',
      });
      assert.equal(expired.find((wait) => wait.onExpiry === "notice")?.followUp?.kind, "run.fixer");
    });

    it("never pushes a wait's expiry out when the thread is parked again", async () => {
      const { waits, now } = await make();
      const soon = new Date(now().getTime() + 60_000);
      const later = new Date(now().getTime() + 3_600_000);
      await waits.wait(T1, "aaa", "checks-pending", ["checks"], soon, RESUME);
      // Re-parking on every event must not keep a wait alive for ever.
      await waits.wait(T1, "aaa", "checks-pending", ["checks", "push"], later, RESUME);
      await waits.wait(T1, "aaa", "checks-pending", ["checks", "push"], undefined, RESUME);
      const [wait] = await waits.list(T1);
      assert.equal(wait?.expiresAt?.getTime(), soon.getTime());
      assert.deepEqual(wait.resumeOn, ["checks", "push"]);
      // An earlier expiry still applies.
      const sooner = new Date(now().getTime() + 30_000);
      await waits.wait(T1, "aaa", "checks-pending", ["checks"], sooner, RESUME);
      assert.equal((await waits.list(T1))[0]?.expiresAt?.getTime(), sooner.getTime());
    });

    it("clears every wait of a thread without enqueueing anything", async () => {
      const { waits, jobs, now } = await make();
      const until = new Date(now().getTime() + 600_000);
      await waits.wait(T1, "aaa", "a", ["push"], until, {
        followUp: { kind: "run.merge", payload: {} },
      });
      await waits.wait(T1, "bbb", "a", ["push"], until, RESUME);
      await waits.wait(T2, "ccc", "a", ["push"], until, RESUME);
      assert.equal(await waits.clear(T1), 2);
      assert.equal(await waits.clear(T1), 0);
      assert.equal((await waits.list(T2)).length, 1);
      assert.equal((await jobs.list()).length, 0);
    });
  });
}

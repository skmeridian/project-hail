// Behaviour of the budget ledger. Run over the in-memory ledger (unit test)
// and over Postgres (integration test); the concurrency cases only prove
// something against the real database.
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";

import type { UsageAmount } from "../../src/core/types.js";
import type { BudgetRule } from "../../src/pipeline/budget.js";
import type { HailBudgetLedger, RunSubject } from "../../src/pipeline/budgetLedger.js";

/** The rules every ledger under test is built with. */
export const CONTRACT_RULES: readonly BudgetRule[] = [
  {
    id: "pr-tokens",
    scope: "thread",
    window: { kind: "per_pr" },
    unit: "tokens",
    limit: 1000,
    softRatio: 0.8,
  },
  {
    id: "day-runs",
    scope: "global",
    window: { kind: "per_day" },
    unit: "agent_runs",
    limit: 12,
    softRatio: 0.5,
  },
  {
    id: "day-usd",
    scope: "repo",
    window: { kind: "per_day" },
    unit: "cost_usd",
    limit: 0.5,
    softRatio: 0.8,
  },
];
/** Reservation lifetime every ledger under test is built with. */
export const CONTRACT_TTL_MS = 60_000;

/** A clock the test moves by hand. */
export interface TestClock {
  now: Date;
}

const tokens = (n: number): UsageAmount => ({ inputTokens: n, outputTokens: 0, estimated: true });
const priced = (costUsd: number): UsageAmount => ({ ...tokens(1), costUsd });
const actual = (i: number, o: number): UsageAmount => ({
  inputTokens: i,
  outputTokens: o,
  estimated: false,
});

function subject(runId: string, over: Partial<RunSubject> = {}): RunSubject {
  return {
    runId,
    threadKey: "octo-org/widgets#7",
    repo: "octo-org/widgets",
    runner: "hosted",
    role: "fix",
    ...over,
  };
}

/** Registers the shared budget-ledger tests. `make` returns an empty ledger using `clock`. */
export function budgetLedgerContract(
  name: string,
  make: (clock: TestClock) => Promise<HailBudgetLedger>,
): void {
  describe(`budget ledger contract: ${name}`, () => {
    const clock: TestClock = { now: new Date("2026-03-01T10:00:00Z") };
    let budget: HailBudgetLedger;
    beforeEach(async () => {
      clock.now = new Date("2026-03-01T10:00:00Z");
      budget = await make(clock);
    });

    const used = async (id: string): Promise<number | undefined> =>
      (await budget.status(subject("x"))).find((s) => "id" in s.limit && s.limit.id === id)?.used;

    it("reserves within the limit and reports the hold in status", async () => {
      const result = await budget.reserve(subject("r1"), tokens(400));
      assert.deepEqual(result, {
        ok: true,
        reservation: {
          id: "r1",
          runId: "r1",
          estimate: { inputTokens: 400, outputTokens: 0, estimated: true },
          expiresAt: new Date("2026-03-01T10:01:00Z"),
        },
      });
      const status = await budget.status(subject("x"));
      assert.deepEqual(
        status.map((s) => [s.limit.scope, s.used, s.level]),
        [
          ["thread", 400, "ok"],
          ["repo", 0, "ok"],
          ["global", 1, "ok"],
        ],
      );
    });

    it("refuses, without reserving anything, when a limit would be crossed", async () => {
      await budget.reserve(subject("r1"), tokens(700));
      const refused = await budget.reserve(subject("r2"), tokens(400));
      assert.equal(refused.ok, false);
      assert.deepEqual(
        !refused.ok && [refused.status.limit.scope, refused.status.used, refused.status.level],
        ["thread", 700, "exhausted"],
      );
      assert.equal(await used("pr-tokens"), 700);
      assert.equal(await used("day-runs"), 1);
      // Another thread is not affected by this thread's limit.
      const other = await budget.reserve(
        subject("r3", { threadKey: "octo-org/widgets#8" }),
        tokens(900),
      );
      assert.equal(other.ok, true);
    });

    it("is idempotent per run", async () => {
      const first = await budget.reserve(subject("r1"), tokens(400));
      const again = await budget.reserve(subject("r1"), tokens(999_999));
      assert.deepEqual(again, first);
      assert.equal(await used("pr-tokens"), 400);
      assert.equal(await used("day-runs"), 1);
    });

    it("replaces the hold with actual usage on settle; the first settle wins", async () => {
      await budget.reserve(subject("r1"), tokens(900));
      const details = { durationMs: 2000, model: "model-a" };
      assert.equal(await budget.settle("r1", actual(100, 50), details), true);
      // A repeat is harmless and still reports the usage as on record.
      assert.equal(await budget.settle("r1", actual(999, 999)), true);
      // No reservation: the figures were not recorded, and the caller is told.
      assert.equal(await budget.settle("missing", actual(1, 1)), false);
      assert.equal(await used("pr-tokens"), 150);
      assert.equal((await budget.reserve(subject("r2"), tokens(800))).ok, true);
    });

    it("gives the hold back on release, and never drops a settled run", async () => {
      await budget.reserve(subject("r1"), tokens(900));
      await budget.release("r1");
      await budget.release("r1");
      assert.equal(await used("pr-tokens"), 0);
      assert.equal(await used("day-runs"), 0);
      await budget.reserve(subject("r2"), tokens(900));
      await budget.settle("r2", actual(900, 0));
      await budget.release("r2");
      assert.equal(await used("pr-tokens"), 900);
    });

    it("counts an expired reservation as estimated spend instead of refunding it", async () => {
      await budget.reserve(subject("dead"), tokens(900));
      clock.now = new Date("2026-03-01T10:02:00Z");
      assert.equal(await budget.expire(), 1);
      assert.equal(await budget.expire(), 0);
      // The dead run may have spent all of it: the hold still counts.
      assert.equal(await used("pr-tokens"), 900);
      assert.equal(await used("day-runs"), 1);
      assert.equal((await budget.reserve(subject("r2"), tokens(900))).ok, false);
    });

    it("records a settle that arrives after the reservation expired", async () => {
      await budget.reserve(subject("slow"), tokens(900));
      clock.now = new Date("2026-03-01T10:02:00Z");
      assert.equal(await budget.expire(), 1);
      assert.equal(await budget.settle("slow", actual(300, 50)), true);
      assert.equal(await used("pr-tokens"), 350);
      // Applied once: a repeat does not replace the recorded figures.
      assert.equal(await budget.settle("slow", actual(1, 1)), true);
      assert.equal(await used("pr-tokens"), 350);
    });

    it("holds the estimated cost of a reservation against a cost limit", async () => {
      const first = await budget.reserve(subject("u1"), priced(0.3));
      assert.equal(first.ok && first.reservation.estimate.costUsd, 0.3);
      assert.equal(await used("day-usd"), 0.3);
      const refused = await budget.reserve(
        subject("u2", { threadKey: "octo-org/widgets#8" }),
        priced(0.3),
      );
      assert.equal(refused.ok, false);
      assert.equal(
        !refused.ok && "id" in refused.status.limit && refused.status.limit.id,
        "day-usd",
      );
      // Settling replaces the held cost with the reported one.
      await budget.settle("u1", { ...actual(1, 0), costUsd: 0.125 });
      assert.equal(await used("day-usd"), 0.125);
    });

    it("does not let a run that reports no cost settle under a cost limit", async () => {
      await budget.reserve(subject("u1"), priced(0.3));
      // The runner reported tokens but no cost: the held 0.3 stands.
      assert.equal(await budget.settle("u1", actual(10, 5)), true);
      assert.equal(await used("day-usd"), 0.3);
      const refused = await budget.reserve(
        subject("u2", { threadKey: "octo-org/widgets#8" }),
        priced(0.3),
      );
      assert.equal(refused.ok, false);
      assert.equal(
        !refused.ok && "id" in refused.status.limit && refused.status.limit.id,
        "day-usd",
      );
    });

    it("clears the hold of an expired reservation released late", async () => {
      await budget.reserve(subject("never"), { ...tokens(900), costUsd: 0.4 });
      clock.now = new Date("2026-03-01T10:02:00Z");
      assert.equal(await budget.expire(), 1);
      assert.equal(await used("pr-tokens"), 900);
      assert.equal(await used("day-usd"), 0.4);
      // The run never started; the host learns it only after the expiry tick.
      await budget.release("never");
      await budget.release("never");
      assert.equal(await used("pr-tokens"), 0);
      assert.equal(await used("day-usd"), 0);
      assert.equal(await used("day-runs"), 0);
      assert.equal((await budget.reserve(subject("r2"), tokens(900))).ok, true);
    });

    it("lets only as many concurrent runs through as a cost limit has room for", async () => {
      // Cost limit 0.5 per day for the repository: of eight simultaneous runs
      // on eight threads, each estimated at 0.25, two fit.
      const results = await Promise.all(
        Array.from({ length: 8 }, (_, i) =>
          budget.reserve(
            subject(`u${String(i)}`, { threadKey: `octo-org/widgets#${String(200 + i)}` }),
            priced(0.25),
          ),
        ),
      );
      assert.equal(results.filter((r) => r.ok).length, 2);
      assert.equal(await used("day-usd"), 0.5);
    });

    it("lets exactly as many concurrent runs through as the limit has room for", async () => {
      // Token limit 1000: of eight simultaneous 300-token reservations, three fit.
      const results = await Promise.all(
        Array.from({ length: 8 }, (_, i) => budget.reserve(subject(`c${String(i)}`), tokens(300))),
      );
      assert.equal(results.filter((r) => r.ok).length, 3);
      assert.equal(await used("pr-tokens"), 900);
    });

    it("holds a global limit across threads under concurrency", async () => {
      // Run limit 12 per day: of 20 simultaneous runs on 20 threads, 12 start.
      const results = await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
          budget.reserve(
            subject(`g${String(i)}`, { threadKey: `octo-org/widgets#${String(100 + i)}` }),
            tokens(1),
          ),
        ),
      );
      assert.equal(results.filter((r) => r.ok).length, 12);
      const refused = results.find((r) => !r.ok);
      assert.equal(refused !== undefined && !refused.ok && refused.status.limit.scope, "global");
      assert.equal(await used("day-runs"), 12);
    });

    it("delivers the same run concurrently as one reservation", async () => {
      const results = await Promise.all(
        Array.from({ length: 8 }, () => budget.reserve(subject("same"), tokens(300))),
      );
      assert.equal(results.filter((r) => r.ok).length, 8);
      assert.equal(await used("pr-tokens"), 300);
      assert.equal(await used("day-runs"), 1);
    });
  });
}

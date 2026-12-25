// Behaviour every usage ledger must have. Run against the in-memory fake
// (unit test) and against Postgres (integration test), so the two cannot drift.
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";

import type { UsageLedger, UsageReservation, UsageSettlement } from "../../src/core/usage.js";

const at = (iso: string): Date => new Date(iso);

function reservation(runId: string, over: Partial<UsageReservation> = {}): UsageReservation {
  return {
    runId,
    threadKey: "octo-org/widgets#7",
    repo: "octo-org/widgets",
    role: "review",
    runner: "local",
    model: "model-a",
    round: 1,
    headSha: "aaa111",
    estimatedTokens: 900,
    at: at("2026-03-01T10:00:00Z"),
    expiresAt: at("2026-03-01T16:00:00Z"),
    ...over,
  };
}

const settlement = (
  inputTokens: number,
  outputTokens: number,
  over: Partial<UsageSettlement> = {},
): UsageSettlement => ({
  usage: { inputTokens, outputTokens, estimated: false },
  durationMs: 0,
  model: null,
  ...over,
});

/** Registers the shared ledger tests. `make` returns an empty ledger each time. */
export function usageLedgerContract(name: string, make: () => Promise<UsageLedger>): void {
  describe(`usage ledger contract: ${name}`, () => {
    let ledger: UsageLedger;
    beforeEach(async () => {
      ledger = await make();
    });

    it("reports zero totals when empty", async () => {
      assert.deepEqual(await ledger.totals({}), {
        tokens: 0,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        agentRuns: 0,
        rounds: 0,
        wallClockSeconds: 0,
        estimated: false,
      });
      assert.deepEqual(await ledger.byDay({}), []);
      assert.deepEqual(await ledger.byThread({}), []);
    });

    it("counts a reservation as spend until it settles", async () => {
      assert.equal(await ledger.reserve(reservation("r1")), true);
      const reserved = await ledger.totals({});
      assert.deepEqual(
        [reserved.tokens, reserved.agentRuns, reserved.rounds, reserved.estimated],
        [900, 1, 1, true],
      );
      const done = settlement(300, 40, {
        usage: { inputTokens: 300, outputTokens: 40, costUsd: 0.125, estimated: false },
        durationMs: 2400,
      });
      assert.equal(await ledger.settle("r1", done, at("2026-03-01T10:01:00Z")), true);
      assert.deepEqual(await ledger.totals({}), {
        tokens: 340,
        inputTokens: 300,
        outputTokens: 40,
        costUsd: 0.125,
        agentRuns: 1,
        rounds: 1,
        wallClockSeconds: 2,
        estimated: false,
      });
    });

    it("is idempotent: a duplicate reserve or settle changes nothing", async () => {
      await ledger.reserve(reservation("r1"));
      assert.equal(await ledger.reserve(reservation("r1", { estimatedTokens: 5000 })), false);
      assert.equal((await ledger.totals({})).tokens, 900);
      assert.equal(await ledger.settle("r1", settlement(1, 1), at("2026-03-01T10:01:00Z")), true);
      const late = at("2026-03-01T10:02:00Z");
      assert.equal(await ledger.settle("r1", settlement(999, 999), late), false);
      assert.equal(await ledger.settle("missing", settlement(999, 999), late), false);
      assert.equal((await ledger.totals({})).tokens, 2);
    });

    it("records a run once under concurrent delivery", async () => {
      const results = await Promise.all(
        Array.from({ length: 8 }, () => ledger.reserve(reservation("r1"))),
      );
      assert.equal(results.filter(Boolean).length, 1);
      assert.equal((await ledger.totals({})).agentRuns, 1);
    });

    it("keeps an estimated settlement marked as estimated", async () => {
      await ledger.reserve(reservation("r1"));
      const estimate = settlement(10, 5, {
        usage: { inputTokens: 10, outputTokens: 5, estimated: true },
      });
      await ledger.settle("r1", estimate, at("2026-03-01T10:01:00Z"));
      const totals = await ledger.totals({});
      assert.deepEqual([totals.tokens, totals.estimated, totals.costUsd], [15, true, 0]);
    });

    it("keeps an expired reservation as estimated spend and still settles it later", async () => {
      await ledger.reserve(
        reservation("old", { expiresAt: at("2026-03-01T11:00:00Z"), estimatedCostUsd: 0.75 }),
      );
      await ledger.reserve(reservation("new"));
      const now = at("2026-03-01T11:00:00Z");
      assert.equal(await ledger.expireReservations(at("2026-03-01T10:59:59Z")), 0);
      assert.equal(await ledger.expireReservations(now), 1);
      assert.equal(await ledger.expireReservations(now), 0);
      const totals = await ledger.totals({});
      assert.deepEqual(
        [totals.tokens, totals.costUsd, totals.agentRuns, totals.estimated],
        [1800, 0.75, 2, true],
      );
      const old = await ledger.get("old");
      assert.deepEqual([old?.state, old?.inputTokens, old?.estimated], ["expired", 900, true]);
      // The run was alive after all: its real figures replace the estimate, once.
      assert.equal(await ledger.settle("old", settlement(1, 1), now), true);
      assert.equal(await ledger.settle("old", settlement(5, 5), now), false);
      assert.equal((await ledger.get("old"))?.state, "settled");
      assert.equal(await ledger.settle("new", settlement(1, 1), now), true);
      const after = await ledger.totals({});
      // It reported no cost, so the 0.75 it held stands rather than zero.
      assert.deepEqual([after.tokens, after.costUsd, after.estimated], [4, 0.75, true]);
    });

    it("holds a reservation's estimated cost until it settles", async () => {
      await ledger.reserve(reservation("r1", { estimatedCostUsd: 1.5 }));
      await ledger.reserve(reservation("r2"));
      await ledger.reserve(reservation("r3", { estimatedCostUsd: -4 }));
      assert.equal((await ledger.totals({})).costUsd, 1.5);
      assert.equal((await ledger.get("r1"))?.costUsd, 1.5);
      assert.equal((await ledger.get("r2"))?.costUsd, undefined);
      const paid = settlement(1, 1, {
        usage: { inputTokens: 1, outputTokens: 1, costUsd: 0.25, estimated: false },
      });
      await ledger.settle("r1", paid, at("2026-03-01T10:01:00Z"));
      assert.equal((await ledger.totals({})).costUsd, 0.25);
    });

    it("settles a run that reported no cost at the cost it held, marked estimated", async () => {
      await ledger.reserve(reservation("r1", { estimatedCostUsd: 1.5 }));
      // Real token counts, but the runner has no prices: not zero dollars.
      await ledger.settle("r1", settlement(300, 40), at("2026-03-01T10:01:00Z"));
      const row = await ledger.get("r1");
      assert.deepEqual(
        [row?.state, row?.inputTokens, row?.outputTokens, row?.costUsd, row?.estimated],
        ["settled", 300, 40, 1.5, true],
      );
      const totals = await ledger.totals({});
      assert.deepEqual([totals.costUsd, totals.estimated], [1.5, true]);
    });

    it("settles an unpriced run that held nothing at the unpriced ceiling", async () => {
      await ledger.reserve(reservation("r1"));
      await ledger.reserve(reservation("r2", { estimatedCostUsd: 1.5 }));
      await ledger.reserve(reservation("r3"));
      await ledger.reserve(reservation("r4"));
      const when = at("2026-03-01T10:01:00Z");
      await ledger.settle("r1", settlement(1, 1, { unpricedCostUsd: 2 }), when);
      // What the reservation held wins over the ceiling.
      await ledger.settle("r2", settlement(1, 1, { unpricedCostUsd: 2 }), when);
      // A reported cost wins over both, and is not an estimate; zero is a report.
      const free = settlement(1, 1, {
        usage: { inputTokens: 1, outputTokens: 1, costUsd: 0, estimated: false },
        unpricedCostUsd: 2,
      });
      await ledger.settle("r3", free, when);
      // Nothing held and no ceiling: the cost stays unknown.
      await ledger.settle("r4", settlement(1, 1), when);
      const rows = await Promise.all(["r1", "r2", "r3", "r4"].map((id) => ledger.get(id)));
      assert.deepEqual(
        rows.map((row) => [row?.costUsd, row?.estimated]),
        [
          [2, true],
          [1.5, true],
          [0, false],
          [undefined, false],
        ],
      );
      assert.equal((await ledger.totals({})).costUsd, 3.5);
    });

    it("drops an expired reservation when its run turns out never to have started", async () => {
      const expiresAt = at("2026-03-01T11:00:00Z");
      await ledger.reserve(reservation("late", { expiresAt, estimatedCostUsd: 0.75 }));
      await ledger.reserve(reservation("done", { expiresAt }));
      await ledger.settle("done", settlement(5, 5), at("2026-03-01T10:01:00Z"));
      assert.equal(await ledger.expireReservations(expiresAt), 1);
      assert.equal((await ledger.get("late"))?.state, "expired");
      assert.equal((await ledger.totals({})).costUsd, 0.75);
      // The release arrives after the tick marked the row expired.
      assert.equal(await ledger.release("late"), true);
      assert.equal(await ledger.release("late"), false);
      assert.equal(await ledger.get("late"), null);
      // A settled run is still never dropped.
      assert.equal(await ledger.release("done"), false);
      const totals = await ledger.totals({});
      assert.deepEqual([totals.tokens, totals.costUsd, totals.agentRuns], [10, 0, 1]);
    });

    it("releases an unsettled reservation, and only that", async () => {
      await ledger.reserve(reservation("r1"));
      await ledger.reserve(reservation("r2"));
      await ledger.settle("r2", settlement(5, 5), at("2026-03-01T10:01:00Z"));
      assert.equal(await ledger.release("r1"), true);
      assert.equal(await ledger.release("r1"), false);
      assert.equal(await ledger.release("r2"), false);
      assert.equal(await ledger.get("r1"), null);
      assert.deepEqual(
        [(await ledger.totals({})).tokens, (await ledger.totals({})).agentRuns],
        [10, 1],
      );
    });

    it("reads a row back as it was written", async () => {
      assert.equal(await ledger.get("r1"), null);
      await ledger.reserve(reservation("r1"));
      assert.deepEqual(await ledger.get("r1"), {
        runId: "r1",
        threadKey: "octo-org/widgets#7",
        repo: "octo-org/widgets",
        role: "review",
        runner: "local",
        model: "model-a",
        round: 1,
        headSha: "aaa111",
        state: "reserved",
        inputTokens: 900,
        outputTokens: 0,
        durationMs: 0,
        estimated: true,
        at: at("2026-03-01T10:00:00Z"),
        expiresAt: at("2026-03-01T16:00:00Z"),
        settledAt: null,
      });
      const done = settlement(3, 4, {
        usage: {
          inputTokens: 3,
          outputTokens: 4,
          cachedInputTokens: 2,
          costUsd: 0.5,
          estimated: false,
        },
        durationMs: 1500,
        model: "model-b",
      });
      await ledger.settle("r1", done, at("2026-03-01T10:05:00Z"));
      const row = await ledger.get("r1");
      assert.deepEqual(
        [
          row?.state,
          row?.model,
          row?.cachedInputTokens,
          row?.costUsd,
          row?.durationMs,
          row?.estimated,
        ],
        ["settled", "model-b", 2, 0.5, 1500, false],
      );
      assert.equal(row?.settledAt?.toISOString(), "2026-03-01T10:05:00.000Z");
    });

    it("filters by run, thread, repo, runner, head, role and start time", async () => {
      await ledger.reserve(reservation("a"));
      await ledger.reserve(
        reservation("b", {
          threadKey: "octo-org/widgets#8",
          runner: "hosted",
          role: "fix",
          headSha: "bbb222",
          estimatedTokens: 100,
        }),
      );
      await ledger.reserve(
        reservation("c", {
          repo: "octo-org/gadgets",
          threadKey: "octo-org/gadgets#1",
          at: at("2026-03-02T01:00:00Z"),
          headSha: null,
          round: null,
          estimatedTokens: 10,
        }),
      );
      const tokens = async (filter: Parameters<UsageLedger["totals"]>[0]): Promise<number> =>
        (await ledger.totals(filter)).tokens;
      assert.equal(await tokens({}), 1010);
      assert.equal(await tokens({ runId: "c" }), 10);
      assert.equal(await tokens({ threadKey: "octo-org/widgets#7" }), 900);
      assert.equal(await tokens({ repo: "octo-org/widgets" }), 1000);
      assert.equal(await tokens({ runner: "hosted" }), 100);
      assert.equal(await tokens({ headSha: "aaa111" }), 900);
      assert.equal(await tokens({ role: "fix" }), 100);
      assert.equal(await tokens({ since: at("2026-03-02T00:00:00Z") }), 10);
      assert.equal(await tokens({ since: at("2026-03-01T10:00:00Z") }), 1010);
      assert.equal(await tokens({ threadKey: "octo-org/widgets#7", role: "fix" }), 0);
      assert.equal((await ledger.totals({})).rounds, 2);
    });

    it("counts rounds per thread and rolls up per UTC day and per thread", async () => {
      await ledger.reserve(reservation("a", { round: 1 }));
      await ledger.reserve(reservation("b", { round: 1, estimatedTokens: 50 }));
      await ledger.reserve(reservation("c", { round: 2, at: at("2026-03-01T23:59:59Z") }));
      await ledger.reserve(
        reservation("d", {
          threadKey: "octo-org/widgets#8",
          round: 1,
          at: at("2026-03-02T00:00:00Z"),
          estimatedTokens: 5000,
        }),
      );
      assert.equal((await ledger.totals({ threadKey: "octo-org/widgets#7" })).rounds, 2);
      assert.equal((await ledger.totals({})).rounds, 3);
      assert.deepEqual(
        (await ledger.byDay({})).map((d) => [d.key, d.tokens, d.agentRuns]),
        [
          ["2026-03-01", 1850, 3],
          ["2026-03-02", 5000, 1],
        ],
      );
      assert.deepEqual(
        (await ledger.byThread({})).map((t) => [t.key, t.tokens, t.rounds]),
        [
          ["octo-org/widgets#8", 5000, 1],
          ["octo-org/widgets#7", 1850, 2],
        ],
      );
      assert.deepEqual(
        (await ledger.byThread({ since: at("2026-03-02T00:00:00Z") })).map((t) => t.key),
        ["octo-org/widgets#8"],
      );
    });
  });
}

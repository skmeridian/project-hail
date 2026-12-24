import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { UsageReservation, UsageSettlement } from "../../src/core/usage.js";
import {
  estimateTokensFromChars,
  reservationEntry,
  usageAmount,
  sumUsage,
  usageInUnit,
  ZERO_USAGE,
} from "../../src/core/usage.js";
import { FakeUsageLedger } from "../fakes/usageLedger.js";

const at = (iso: string): Date => new Date(iso);

function reservation(runId: string, over: Partial<UsageReservation> = {}): UsageReservation {
  return {
    runId,
    threadKey: "octo-org/widgets#7",
    repo: "octo-org/widgets",
    role: "reviewer",
    runner: "local",
    model: "model-a",
    round: 1,
    headSha: "aaa111",
    estimatedTokens: 900,
    at: at("2026-03-01T10:00:00Z"),
    ...over,
  };
}

describe("estimateTokensFromChars", () => {
  it("errs high and never goes negative", () => {
    assert.equal(estimateTokensFromChars(0), 0);
    assert.equal(estimateTokensFromChars(-5), 0);
    assert.equal(estimateTokensFromChars(Number.NaN), 0);
    assert.equal(estimateTokensFromChars(1), 1);
    assert.equal(estimateTokensFromChars(3), 1);
    assert.equal(estimateTokensFromChars(4), 2);
    assert.equal(estimateTokensFromChars(3000), 1000);
  });
});

describe("usageAmount", () => {
  const fallback = { promptChars: 3000, outputChars: 300 };

  it("uses reported numbers as they are", () => {
    const amount = usageAmount(
      { inputTokens: 500, outputTokens: 50, cachedInputTokens: 400, costUsd: 0.02 },
      fallback,
    );
    assert.deepEqual(amount, {
      inputTokens: 500,
      outputTokens: 50,
      cachedInputTokens: 400,
      costUsd: 0.02,
      estimated: false,
    });
  });

  it("estimates from text sizes and says so when nothing is reported", () => {
    assert.deepEqual(usageAmount(null, fallback), {
      inputTokens: 1000,
      outputTokens: 100,
      estimated: true,
    });
  });

  it("estimates both counts when only one is reported, and keeps a reported cost", () => {
    const amount = usageAmount({ inputTokens: 5, costUsd: 0.5 }, fallback);
    assert.deepEqual(amount, {
      inputTokens: 1000,
      outputTokens: 100,
      costUsd: 0.5,
      estimated: true,
    });
  });

  it("rejects negative and non-finite reports rather than recording them", () => {
    const amount = usageAmount(
      { inputTokens: -1, outputTokens: Number.NaN, costUsd: -3 },
      fallback,
    );
    assert.equal(amount.estimated, true);
    assert.equal("costUsd" in amount, false);
  });
});

describe("sumUsage and usageInUnit", () => {
  it("returns zero totals for no rows", () => {
    assert.deepEqual(sumUsage([]), ZERO_USAGE);
  });

  it("adds rows, counts distinct rounds per thread and flags estimates", () => {
    const a = { ...reservationEntry(reservation("a")), inputTokens: 100, outputTokens: 20 };
    const b = {
      ...reservationEntry(reservation("b")),
      inputTokens: 10,
      outputTokens: 5,
      costUsd: 0.25,
      durationMs: 90_500,
      estimated: false,
    };
    const c = { ...reservationEntry(reservation("c", { round: 2 })), estimated: false };
    const d = { ...reservationEntry(reservation("d", { threadKey: "octo-org/widgets#8" })) };
    assert.equal("costUsd" in d, false);
    const totals = sumUsage([a, b, c, d]);
    assert.equal(totals.tokens, 100 + 20 + 10 + 5 + 900 + 900);
    assert.equal(totals.agentRuns, 4);
    assert.equal(totals.rounds, 3);
    assert.equal(totals.costUsd, 0.25);
    assert.equal(totals.wallClockSeconds, 91);
    assert.equal(totals.estimated, true);
    assert.equal(usageInUnit(totals, "tokens"), totals.tokens);
    assert.equal(usageInUnit(totals, "cost_usd"), 0.25);
    assert.equal(usageInUnit(totals, "agent_runs"), 4);
    assert.equal(usageInUnit(totals, "rounds"), 3);
    assert.equal(usageInUnit(totals, "wall_clock"), 91);
  });
});

const settlement = (
  inputTokens: number,
  outputTokens: number,
  durationMs = 0,
): UsageSettlement => ({
  usage: { inputTokens, outputTokens, estimated: false },
  durationMs,
  model: null,
});

describe("usage ledger behaviour (fake)", () => {
  it("counts a reservation as spend until it settles", async () => {
    const ledger = new FakeUsageLedger();
    assert.equal(await ledger.reserve(reservation("r1")), true);
    assert.equal((await ledger.totals({})).tokens, 900);
    const actuals = settlement(300, 40, 2000);
    assert.equal(await ledger.settle("r1", actuals, at("2026-03-01T10:01:00Z")), true);
    const totals = await ledger.totals({});
    assert.equal(totals.tokens, 340);
    assert.equal(totals.estimated, false);
    assert.equal(ledger.rows.get("r1")?.model, "model-a");
  });

  it("is idempotent: a duplicate reserve or settle changes nothing", async () => {
    const ledger = new FakeUsageLedger();
    await ledger.reserve(reservation("r1"));
    assert.equal(await ledger.reserve(reservation("r1", { estimatedTokens: 5000 })), false);
    const actuals = settlement(1, 1);
    await ledger.settle("r1", actuals, at("2026-03-01T10:01:00Z"));
    const again = settlement(999, 999);
    assert.equal(await ledger.settle("r1", again, at("2026-03-01T10:02:00Z")), false);
    assert.equal(await ledger.settle("missing", again, at("2026-03-01T10:02:00Z")), false);
    assert.equal((await ledger.totals({})).tokens, 2);
  });

  it("keeps the estimate of an abandoned run counted", async () => {
    const ledger = new FakeUsageLedger();
    await ledger.reserve(reservation("old"));
    await ledger.reserve(reservation("new", { at: at("2026-03-01T12:00:00Z") }));
    const changed = await ledger.abandonStale(
      at("2026-03-01T11:00:00Z"),
      at("2026-03-01T12:30:00Z"),
    );
    assert.equal(changed, 1);
    assert.equal(ledger.rows.get("old")?.state, "abandoned");
    assert.equal(ledger.rows.get("new")?.state, "reserved");
    assert.equal((await ledger.totals({})).tokens, 1800);
  });

  it("filters by thread, repo, runner, run and start time, and rolls up", async () => {
    const ledger = new FakeUsageLedger();
    await ledger.reserve(reservation("a"));
    await ledger.reserve(
      reservation("b", { threadKey: "octo-org/widgets#8", runner: "hosted", estimatedTokens: 100 }),
    );
    await ledger.reserve(
      reservation("c", {
        repo: "octo-org/gadgets",
        threadKey: "octo-org/gadgets#1",
        at: at("2026-03-02T01:00:00Z"),
        estimatedTokens: 10,
      }),
    );
    assert.equal((await ledger.totals({ threadKey: "octo-org/widgets#7" })).tokens, 900);
    assert.equal((await ledger.totals({ repo: "octo-org/widgets" })).tokens, 1000);
    assert.equal((await ledger.totals({ runner: "hosted" })).tokens, 100);
    assert.equal((await ledger.totals({ runId: "c" })).tokens, 10);
    assert.equal((await ledger.totals({ headSha: "aaa111", role: "reviewer" })).tokens, 1010);
    assert.equal((await ledger.totals({ headSha: "bbb222" })).tokens, 0);
    assert.equal((await ledger.totals({ role: "fixer" })).tokens, 0);
    assert.equal((await ledger.totals({ since: at("2026-03-02T00:00:00Z") })).tokens, 10);
    assert.deepEqual(
      (await ledger.byDay({})).map((d) => [d.key, d.tokens]),
      [
        ["2026-03-01", 1000],
        ["2026-03-02", 10],
      ],
    );
    assert.deepEqual(
      (await ledger.byThread({})).map((t) => [t.key, t.tokens]),
      [
        ["octo-org/widgets#7", 900],
        ["octo-org/widgets#8", 100],
        ["octo-org/gadgets#1", 10],
      ],
    );
  });
});

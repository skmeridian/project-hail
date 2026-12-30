import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { UsageReservation } from "../../src/core/usage.js";
import {
  estimateTokensFromChars,
  reservationEntry,
  usageAmount,
  sumUsage,
  usageInUnit,
  ZERO_USAGE,
} from "../../src/core/usage.js";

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
    expiresAt: new Date("2027-01-01T00:00:00Z"),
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

  it("counts no round for an issue, as the ledger does", () => {
    const issue = reservation("e", { threadKey: "issue:main@42#12" });
    const totals = sumUsage([reservationEntry(issue)]);
    assert.deepEqual([totals.agentRuns, totals.rounds], [1, 0]);
  });
});

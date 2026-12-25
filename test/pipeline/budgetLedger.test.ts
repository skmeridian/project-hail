import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createBudgetLedger } from "../../src/pipeline/budgetLedger.js";
import { createFakeBudgetLedger, serialExclusive } from "../fakes/budgetLedger.js";
import { MemoryLogger } from "../fakes/logger.js";
import { FakeUsageLedger } from "../fakes/usageLedger.js";
import { budgetLedgerContract, CONTRACT_RULES, CONTRACT_TTL_MS } from "./budgetLedger.contract.js";

budgetLedgerContract("in-memory", (clock) =>
  Promise.resolve(createFakeBudgetLedger(CONTRACT_RULES, () => clock.now, CONTRACT_TTL_MS).budget),
);

describe("createBudgetLedger", () => {
  const now = (): Date => new Date("2026-03-01T10:00:00Z");

  it("refuses invalid rules at construction", () => {
    const ledger = new FakeUsageLedger();
    const bad = [{ ...CONTRACT_RULES[0], id: "bad", limit: 0 }] as typeof CONTRACT_RULES;
    assert.throws(
      () => createBudgetLedger({ rules: bad, ledger, exclusive: serialExclusive(ledger), now }),
      TypeError,
    );
  });

  it("records role, model, round and head on the ledger row, and holds for six hours by default", async () => {
    const { budget, usage } = createFakeBudgetLedger(CONTRACT_RULES, now);
    const result = await budget.reserve(
      {
        runId: "r1",
        threadKey: "octo-org/widgets#7",
        repo: "octo-org/widgets",
        runner: "hosted",
        role: "review",
        model: "model-a",
        round: 2,
        headSha: "aaa111",
      },
      { inputTokens: 100, outputTokens: 20, costUsd: 0.5, estimated: true },
    );
    assert.equal(
      result.ok && result.reservation.expiresAt.toISOString(),
      "2026-03-01T16:00:00.000Z",
    );
    const row = usage.rows.get("r1");
    assert.deepEqual(
      [row?.role, row?.model, row?.round, row?.headSha, row?.inputTokens, row?.state],
      ["review", "model-a", 2, "aaa111", 120, "reserved"],
    );
  });

  it("logs a settle that found no reservation, and stays quiet about a repeat", async () => {
    const ledger = new FakeUsageLedger();
    const log = new MemoryLogger();
    const budget = createBudgetLedger({
      rules: CONTRACT_RULES,
      ledger,
      exclusive: serialExclusive(ledger),
      now,
      log,
    });
    const subject = {
      runId: "r1",
      threadKey: "octo-org/widgets#7",
      repo: "octo-org/widgets",
      runner: "hosted",
    };
    await budget.reserve(subject, { inputTokens: 10, outputTokens: 0, estimated: true });
    const spent = { inputTokens: 7, outputTokens: 3, costUsd: 0.25, estimated: false };
    assert.equal(await budget.settle("r1", spent), true);
    assert.equal(await budget.settle("r1", spent), true);
    assert.deepEqual(log.names(), []);

    assert.equal(await budget.settle("gone", spent), false);
    assert.deepEqual(log.events, [
      {
        name: "budget.settle.failed",
        fields: {
          run_id: "gone",
          reason: "no-reservation",
          input_count: 7,
          output_count: 3,
          cost_usd: 0.25,
          estimated: false,
        },
      },
    ]);
  });

  it("holds the estimated cost on the ledger row", async () => {
    const { budget, usage } = createFakeBudgetLedger(CONTRACT_RULES, now);
    const subject = {
      runId: "r1",
      threadKey: "octo-org/widgets#7",
      repo: "octo-org/widgets",
      runner: "hosted",
    };
    await budget.reserve(subject, {
      inputTokens: 1,
      outputTokens: 0,
      costUsd: 0.4,
      estimated: true,
    });
    assert.equal(usage.rows.get("r1")?.costUsd, 0.4);
    // A replayed reserve reports the same hold, cost included.
    const again = await budget.reserve(subject, {
      inputTokens: 9,
      outputTokens: 9,
      estimated: true,
    });
    assert.equal(again.ok && again.reservation.estimate.costUsd, 0.4);
  });

  it("uses rounds from verdict records and counts a new round against a round limit", async () => {
    const rules = [
      {
        id: "rounds",
        scope: "thread",
        window: { kind: "per_pr" },
        unit: "rounds",
        limit: 2,
        softRatio: 1,
      },
    ] as const;
    const { budget } = createFakeBudgetLedger(rules, now);
    const subject = { threadKey: "octo-org/widgets#7", repo: "octo-org/widgets", runner: "hosted" };
    const amount = { inputTokens: 1, outputTokens: 0, estimated: true };
    const ok = await budget.reserve(
      { ...subject, runId: "a", rounds: 1, startsRound: true },
      amount,
    );
    assert.equal(ok.ok, true);
    const refused = await budget.reserve(
      { ...subject, runId: "b", rounds: 2, startsRound: true },
      amount,
    );
    assert.equal(refused.ok, false);
  });
});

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
      () =>
        createBudgetLedger({
          rules: bad,
          ledger,
          exclusive: serialExclusive(ledger),
          now,
          unpricedCostUsd: null,
        }),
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
      unpricedCostUsd: null,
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

  it("names a limit that is reached before a narrower one only this run is too large for", async () => {
    const rule = { window: { kind: "per_day" as const }, unit: "tokens" as const, softRatio: 0.8 };
    const rules = [
      { ...rule, id: "repo-day", scope: "repo" as const, limit: 100 },
      { ...rule, id: "all-day", scope: "global" as const, limit: 90 },
    ];
    const { budget } = createFakeBudgetLedger(rules, now);
    const subject = { threadKey: "octo-org/widgets#7", repo: "octo-org/widgets", runner: "hosted" };
    const size = (inputTokens: number) => ({ inputTokens, outputTokens: 0, estimated: true });
    assert.ok((await budget.reserve({ ...subject, runId: "r1" }, size(85))).ok);
    const narrow = await budget.reserve({ ...subject, runId: "r2" }, size(20));
    assert.ok(!narrow.ok);
    assert.deepEqual([narrow.status.limit.scope, narrow.status.projected], ["repo", 105]);
    assert.ok((await budget.reserve({ ...subject, runId: "r3" }, size(5))).ok);
    const reached = await budget.reserve({ ...subject, runId: "r4" }, size(20));
    assert.equal(!reached.ok && reached.status.limit.scope, "global");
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

  it("holds the unpriced ceiling for a run without a price, and settles at it", async () => {
    // Cost limit 0.5 per day for the repository; an unpriced run holds 0.3.
    const { budget, usage } = createFakeBudgetLedger(CONTRACT_RULES, now, undefined, 0.3);
    const subject = (runId: string, pr: number) => ({
      runId,
      threadKey: `octo-org/widgets#${String(pr)}`,
      repo: "octo-org/widgets",
      runner: "local",
    });
    const unpriced = { inputTokens: 100, outputTokens: 0, estimated: true };
    const first = await budget.reserve(subject("r1", 7), unpriced);
    assert.equal(first.ok && first.reservation.estimate.costUsd, 0.3);
    // A second unpriced run would cross the cost limit: it does not start.
    const second = await budget.reserve(subject("r2", 8), unpriced);
    assert.equal(second.ok, false);
    assert.equal(!second.ok && second.status.limit.unit, "cost_usd");
    // The runner reports tokens and no cost: the row keeps 0.3, as an estimate.
    await budget.settle("r1", { inputTokens: 80, outputTokens: 10, estimated: false });
    const row = usage.rows.get("r1");
    assert.deepEqual(
      [row?.state, row?.inputTokens, row?.costUsd, row?.estimated],
      ["settled", 80, 0.3, true],
    );
    assert.equal((await budget.reserve(subject("r3", 9), unpriced)).ok, false);
    // A reported cost is taken as it is.
    await budget.reserve({ ...subject("r4", 7), repo: "octo-org/gadgets" }, unpriced);
    await budget.settle("r4", { inputTokens: 1, outputTokens: 1, costUsd: 0.01, estimated: false });
    assert.deepEqual(
      [usage.rows.get("r4")?.costUsd, usage.rows.get("r4")?.estimated],
      [0.01, false],
    );
  });

  it("settles a row reserved before a ceiling was configured at the ceiling", async () => {
    const usage = new FakeUsageLedger();
    const build = (unpricedCostUsd: number | null) =>
      createBudgetLedger({
        rules: CONTRACT_RULES,
        ledger: usage,
        exclusive: serialExclusive(usage),
        now,
        unpricedCostUsd,
      });
    const subject = {
      runId: "r1",
      threadKey: "octo-org/widgets#7",
      repo: "octo-org/widgets",
      runner: "local",
    };
    await build(null).reserve(subject, { inputTokens: 5, outputTokens: 0, estimated: true });
    assert.equal(usage.rows.get("r1")?.costUsd, undefined);
    await build(0.2).settle("r1", { inputTokens: 5, outputTokens: 1, estimated: false });
    assert.deepEqual([usage.rows.get("r1")?.costUsd, usage.rows.get("r1")?.estimated], [0.2, true]);
  });
});

import type { UsageLedger } from "../../src/core/usage.js";
import type { ExclusiveLedger } from "../../src/core/usageStore.js";
import type { BudgetRule } from "../../src/pipeline/budget.js";
import type { HailBudgetLedger } from "../../src/pipeline/budgetLedger.js";
import { createBudgetLedger } from "../../src/pipeline/budgetLedger.js";
import { FakeUsageLedger } from "./usageLedger.js";

/**
 * Exclusive access for an in-memory ledger: blocks run one after another, in
 * arrival order, which is what the Postgres advisory lock provides.
 */
export function serialExclusive(ledger: UsageLedger): ExclusiveLedger {
  let tail: Promise<unknown> = Promise.resolve();
  return (_threadKey, fn) => {
    const run = tail.then(() => fn(ledger));
    tail = run.catch(() => undefined);
    return run;
  };
}

/** An in-memory budget ledger: the real logic over the fake usage ledger. */
export function createFakeBudgetLedger(
  rules: readonly BudgetRule[],
  now: () => Date,
  reservationTtlMs?: number,
  unpricedCostUsd: number | null = null,
): { budget: HailBudgetLedger; usage: FakeUsageLedger } {
  const usage = new FakeUsageLedger();
  const budget = createBudgetLedger({
    rules,
    ledger: usage,
    exclusive: serialExclusive(usage),
    now,
    unpricedCostUsd,
    ...(reservationTtlMs === undefined ? {} : { reservationTtlMs }),
  });
  return { budget, usage };
}

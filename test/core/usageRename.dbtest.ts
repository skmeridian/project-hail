// Usage and budgets of a renamed repository, against the migrated schema.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import type { SqlParam } from "../../src/core/db.js";
import { unfenced } from "../../src/core/ownershipFence.js";
import { PgThreadStore } from "../../src/core/threads.js";
import type { Queryable, TransactionalDb } from "../../src/core/usageStore.js";
import { createUsageLedger, exclusiveLedger } from "../../src/core/usageStore.js";
import { createBudgetLedger } from "../../src/pipeline/budgetLedger.js";
import { openTestDb } from "./support/testDb.js";
import type { TestDb } from "./support/testDb.js";

const OLD = "octo-org/gadgets";
const NEW = "octo-org/widgets";
const fence = unfenced("usage rename test without an owner");
const NOW = new Date("2031-03-04T12:00:00Z");

let testDb: TestDb;

before(async () => {
  testDb = await openTestDb();
});
after(async () => {
  await testDb.close();
});
beforeEach(async () => {
  await testDb.db.query("TRUNCATE thread, usage_ledger");
});

const adapt = (query: TestDb["db"]["query"]): Queryable => ({
  query: (text, values) => query(text, values as readonly SqlParam[] | undefined),
});
const ledgerDb = (): TransactionalDb => ({
  ...adapt((text, params) => testDb.db.query(text, params)),
  transaction: (fn) =>
    testDb.db.transaction((tx) => fn(adapt((text, params) => tx.query(text, params)))),
});
const ledger = () => createUsageLedger(ledgerDb());

const see = (repo: string, pr: number, repoId = "repo-42") =>
  new PgThreadStore(testDb.db, { fence: unfenced("rename tests without an owner") }).ensure(
    `${repo}#${String(pr)}`,
    repo,
    pr,
    repoId,
  );

/** One settled run of a pull request. */
async function spend(repo: string, pr: number, tokens: number): Promise<void> {
  const runId = `${repo}#${String(pr)}/run`;
  await ledger().reserve({
    runId,
    threadKey: `${repo}#${String(pr)}`,
    repo,
    role: "fixer",
    runner: "alpha",
    model: null,
    round: 1,
    headSha: "aaa",
    estimatedTokens: tokens,
    at: NOW,
    expiresAt: new Date(NOW.getTime() + 3_600_000),
  });
  const usage = { inputTokens: tokens, outputTokens: 0, estimated: false };
  assert.equal(await ledger().settle(runId, { usage, durationMs: 1, model: null }, NOW), true);
}

const tokens = async (filter: { threadKey?: string; repo?: string }): Promise<number> =>
  (await ledger().totals(filter)).tokens;

describe("usage of a renamed repository", () => {
  it("moves with the pull request, so its budget is still spent", async () => {
    await see(OLD, 7);
    await spend(OLD, 7, 100);
    await see(NEW, 7);
    assert.equal(await tokens({ threadKey: `${NEW}#7` }), 100);
    assert.equal(await tokens({ threadKey: `${OLD}#7` }), 0);
    const budget = createBudgetLedger({
      rules: [
        {
          id: "pr",
          scope: "thread",
          window: { kind: "per_pr" },
          unit: "tokens",
          limit: 100,
          softRatio: 0.8,
        },
      ],
      ledger: ledger(),
      exclusive: exclusiveLedger(ledgerDb(), { fence }),
      now: () => NOW,
      unpricedCostUsd: null,
    });
    const next = await budget.reserve(
      { runId: "next", threadKey: `${NEW}#7`, repo: NEW, runner: "alpha" },
      { inputTokens: 1, outputTokens: 0, estimated: true },
    );
    assert.equal(next.ok, false);
  });

  it("counts against the repository before the other pull requests are seen again", async () => {
    await see(OLD, 7);
    await see(OLD, 8);
    await spend(OLD, 7, 100);
    await spend(OLD, 8, 10);
    await see(NEW, 7);
    assert.equal(await tokens({ repo: NEW }), 110);
    assert.equal(await tokens({ threadKey: `${OLD}#8` }), 10);
    await see(NEW, 8);
    assert.equal(await tokens({ threadKey: `${NEW}#8` }), 10);
    assert.equal(await tokens({ repo: NEW }), 110);
  });

  it("counts against the repository when a new pull request is the first thing seen", async () => {
    await see(OLD, 7);
    await spend(OLD, 7, 100);
    await see(NEW, 9);
    assert.equal(await tokens({ repo: NEW }), 100);
  });

  it("leaves the usage of another repository that took the old name", async () => {
    await see(OLD, 7);
    await spend(OLD, 7, 100);
    await see(OLD, 8, "repo-99");
    await spend(OLD, 8, 10);
    await see(NEW, 7);
    assert.equal(await tokens({ repo: OLD }), 10);
    assert.equal(await tokens({ repo: NEW }), 100);
  });

  it("does not miss a reservation that is being made during the rename", async () => {
    await see(OLD, 7);
    let renamed: Promise<unknown> = Promise.resolve();
    await exclusiveLedger(ledgerDb(), { fence })(`${OLD}#7`, async (locked) => {
      await locked.reserve({
        runId: "slow",
        threadKey: `${OLD}#7`,
        repo: OLD,
        role: "fixer",
        runner: "alpha",
        model: null,
        round: 1,
        headSha: "aaa",
        estimatedTokens: 5,
        at: NOW,
        expiresAt: new Date(NOW.getTime() + 3_600_000),
      });
      renamed = see(NEW, 7);
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    await renamed;
    assert.equal(await tokens({ threadKey: `${NEW}#7` }), 5);
  });
});

// Integration tests: the Postgres ledger, breaker and preserved-work stores
// must pass the same contract suites as the in-memory fakes, against a real
// database. Run with `pnpm test:db` (needs HAIL_TEST_DATABASE_URL).
//
// The tests work in their own schema, created from this module's migration
// files and dropped afterwards, so they leave nothing behind and cannot
// collide with other integration tests sharing the database.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import pg from "pg";

import { createArtifactStore } from "../../src/core/artifacts.js";
import { createBreakerStore } from "../../src/core/breakerStore.js";
import { unfenced } from "../../src/core/ownershipFence.js";
import type { Queryable, TransactionalDb } from "../../src/core/usageStore.js";
import { createUsageLedger, exclusiveLedger } from "../../src/core/usageStore.js";
import { createBudgetLedger } from "../../src/pipeline/budgetLedger.js";
import {
  budgetLedgerContract,
  CONTRACT_RULES,
  CONTRACT_TTL_MS,
} from "../pipeline/budgetLedger.contract.js";
import { artifactStoreContract } from "./artifactStore.contract.js";
import { breakerStoreContract, CONTRACT_NOW, CONTRACT_THREAD } from "./breakerStore.contract.js";
import { usageLedgerContract } from "./usageLedger.contract.js";

const MIGRATIONS = [
  "002_thread.sql",
  "017_thread_former_keys.sql",
  "110_usage.sql",
  "111_breakers.sql",
  "112_artifacts.sql",
  "115_breaker_repo_id.sql",
  "250_build_item.sql",
];
const TABLES = "usage_ledger, breaker, breaker_audit, preserved_work";
const schema = `hail_budget_test_${randomBytes(6).toString("hex")}`;

const fence = unfenced("store contract tests without an owner");

let pool: pg.Pool | undefined;

function db(): Queryable {
  return {
    async query(text, values) {
      assert.ok(pool, "pool is created in before()");
      const result = await pool.query(text, values === undefined ? [] : [...values]);
      return { rows: result.rows as Record<string, unknown>[], rowCount: result.rowCount };
    },
  };
}

type Rows = { rows: Record<string, unknown>[]; rowCount: number | null };

function transactional(): TransactionalDb {
  return {
    ...db(),
    async transaction(fn) {
      assert.ok(pool, "pool is created in before()");
      const client = await pool.connect();
      const tx: Queryable = {
        async query(text, values): Promise<Rows> {
          const result = await client.query(text, values === undefined ? [] : [...values]);
          return { rows: result.rows as Record<string, unknown>[], rowCount: result.rowCount };
        },
      };
      try {
        await client.query("BEGIN");
        const value = await fn(tx);
        await client.query("COMMIT");
        return value;
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },
  };
}

async function applyMigrations(): Promise<void> {
  for (const file of MIGRATIONS) {
    await db().query(await readFile(join("migrations", file), "utf8"));
  }
}

async function empty(): Promise<TransactionalDb> {
  await db().query(`TRUNCATE ${TABLES} RESTART IDENTITY`);
  return transactional();
}

before(async () => {
  const connectionString = process.env["HAIL_TEST_DATABASE_URL"];
  assert.ok(connectionString, "HAIL_TEST_DATABASE_URL must be set (scripts/test-db.mjs checks)");
  const admin = new pg.Client({ connectionString });
  await admin.connect();
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
  } finally {
    await admin.end();
  }
  pool = new pg.Pool({ connectionString, max: 8, options: `-c search_path=${schema}` });
  await applyMigrations();
});

after(async () => {
  if (pool === undefined) return;
  await pool.query(`DROP SCHEMA ${schema} CASCADE`);
  await pool.end();
});

usageLedgerContract("postgres", async () => createUsageLedger(await empty(), "main"));
breakerStoreContract("postgres", async () => {
  const empties = await empty();
  const { threadKey, repo, pr } = CONTRACT_THREAD;
  await empties.query(
    "INSERT INTO thread (thread_key, repo, pr) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
    [threadKey, repo, pr],
  );
  return createBreakerStore(empties, () => CONTRACT_NOW);
});
artifactStoreContract("postgres", async () => createArtifactStore(await empty(), { fence }));
budgetLedgerContract("postgres", async (clock) => {
  await empty();
  return createBudgetLedger({
    rules: CONTRACT_RULES,
    ledger: createUsageLedger(db(), "main"),
    exclusive: exclusiveLedger(transactional(), { fence, defaultForgeId: "main" }),
    now: () => clock.now,
    reservationTtlMs: CONTRACT_TTL_MS,
    unpricedCostUsd: null,
  });
});

describe("budget store migrations and SQL details", () => {
  it("can be applied again without error or data loss", async () => {
    const ledger = createUsageLedger(await empty(), "main");
    await ledger.reserve({
      runId: "r1",
      threadKey: "octo-org/widgets#7",
      repo: "octo-org/widgets",
      role: "review",
      runner: "local",
      model: null,
      round: null,
      headSha: null,
      estimatedTokens: 5,
      at: CONTRACT_NOW,
      expiresAt: new Date("2027-01-01T00:00:00Z"),
    });
    await applyMigrations();
    assert.equal((await ledger.totals({})).tokens, 5);
  });

  it("rolls back a reservation when its exclusive block fails", async () => {
    await empty();
    const exclusive = exclusiveLedger(transactional(), { fence, defaultForgeId: "main" });
    await assert.rejects(
      exclusive("octo-org/widgets#7", async (ledger) => {
        await ledger.reserve({
          runId: "doomed",
          threadKey: "octo-org/widgets#7",
          repo: "octo-org/widgets",
          role: "fix",
          runner: "hosted",
          model: null,
          round: null,
          headSha: null,
          estimatedTokens: 5,
          at: CONTRACT_NOW,
          expiresAt: new Date("2027-01-01T00:00:00Z"),
        });
        throw new Error("boom");
      }),
      /boom/u,
    );
    assert.equal(await createUsageLedger(db(), "main").get("doomed"), null);
  });

  it("stores token counts beyond 32 bits and fractional cost exactly", async () => {
    const ledger = createUsageLedger(await empty(), "main");
    const reservation = {
      threadKey: "octo-org/widgets#7",
      repo: "octo-org/widgets",
      role: "fix",
      runner: "hosted",
      model: null,
      round: null,
      headSha: null,
      estimatedTokens: 0,
      at: CONTRACT_NOW,
      expiresAt: new Date("2027-01-01T00:00:00Z"),
    };
    for (const runId of ["a", "b"]) {
      await ledger.reserve({ ...reservation, runId });
      await ledger.settle(
        runId,
        {
          usage: { inputTokens: 3_000_000_000, outputTokens: 1, costUsd: 0.1, estimated: false },
          durationMs: 1,
          model: "model-b",
        },
        CONTRACT_NOW,
      );
    }
    const totals = await ledger.totals({});
    assert.equal(totals.tokens, 6_000_000_002);
    assert.equal(totals.costUsd, 0.2);
    const row = await db().query("SELECT model, state FROM usage_ledger WHERE run_id = 'a'");
    assert.deepEqual(row.rows[0], { model: "model-b", state: "settled" });
  });

  it("audits every open, replacement and close with the actor", async () => {
    const store = createBreakerStore(await empty(), () => CONTRACT_NOW);
    const breaker = {
      scope: "global",
      scopeId: "",
      reason: "manual",
      until: null,
      nextProbeAt: null,
      detail: {},
    } as const;
    await store.open(breaker);
    await store.open(breaker);
    assert.equal(await store.openIfAbsent(breaker, CONTRACT_NOW), false);
    await store.close("global", "", "alice");
    assert.equal(await store.openIfAbsent(breaker, CONTRACT_NOW), true);
    const audit = await db().query("SELECT action, actor FROM breaker_audit ORDER BY id");
    assert.deepEqual(
      audit.rows.map((row) => [row["action"], row["actor"]]),
      [
        ["opened", "hail"],
        ["replaced", "hail"],
        ["closed", "alice"],
        ["opened", "hail"],
      ],
    );
  });

  it("reports a damaged patch as absent", async () => {
    const store = createArtifactStore(await empty(), { fence });
    await store.save({
      id: "w1",
      threadKey: "octo-org/widgets#7",
      headSha: "aaa111",
      baseSha: "000aaa",
      runId: "run-1",
      patch: new Uint8Array([1, 2, 3]),
      createdAt: CONTRACT_NOW,
    });
    await db().query("UPDATE preserved_work SET patch = $1 WHERE id = 'w1'", [Buffer.from([9])]);
    assert.equal(await store.read("w1"), null);
  });
});

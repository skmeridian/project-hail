// Runs the store contract against real Postgres, with the real migration.
// Everything happens in a schema of its own, dropped at the end, so this file
// neither depends on nor disturbs any other integration test.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import pg from "pg";

import { PgGenerationStore } from "../../src/supervisor/pgGenerationStore.js";
import { PgReloadRequestStore } from "../../src/supervisor/pgReloadRequestStore.js";
import { storeContract } from "./storeContract.js";

const MIGRATION = join(import.meta.dirname, "..", "..", "migrations", "120_worker_generation.sql");
const SCHEMA = `hail_supervisor_test_${String(process.pid)}`;

const connectionString = process.env["HAIL_TEST_DATABASE_URL"];
assert.ok(connectionString, "HAIL_TEST_DATABASE_URL must be set (scripts/test-db.mjs checks)");

const pool = new pg.Pool({ connectionString, max: 4, options: `-c search_path=${SCHEMA}` });
const stores = {
  generations: new PgGenerationStore(pool),
  reloads: new PgReloadRequestStore(pool),
};

before(async () => {
  const sql = await readFile(MIGRATION, "utf8");
  await pool.query(`CREATE SCHEMA ${SCHEMA}`);
  await pool.query(sql);
  // Re-runnable: applying the migration a second time changes nothing and does not fail.
  await pool.query(sql);
});

after(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
  await pool.end();
});

storeContract("postgres", () => stores);

describe("postgres: generation store under concurrency", () => {
  it("lets exactly one of many concurrent writers make the same move", async () => {
    const made = await stores.generations.create({ supervisor: "race", host: "h", version: "1" });
    await stores.generations.transition(made.id, "starting", "probing");
    const results = await Promise.all(
      Array.from({ length: 12 }, () => stores.generations.transition(made.id, "probing", "live")),
    );
    assert.equal(results.filter(Boolean).length, 1);
    assert.equal((await stores.generations.get(made.id))?.state, "live");
  });

  it("lets exactly one of many concurrent completions answer a reload request", async () => {
    const made = await stores.reloads.request({ supervisor: "race", requestedBy: "alice" });
    const counts = await Promise.all(
      Array.from({ length: 12 }, (_, index) =>
        stores.reloads.complete([made.id], {
          outcome: index % 2 === 0 ? "promoted" : "rejected",
          generationId: null,
          detail: null,
        }),
      ),
    );
    assert.equal(
      counts.reduce((sum, count) => sum + count, 0),
      1,
    );
  });

  it("rejects a state outside the state machine at the database level", async () => {
    await assert.rejects(() =>
      pool.query(
        "INSERT INTO worker_generation (supervisor, host, version, state) VALUES ('s', 'h', '1', 'zombie')",
      ),
    );
  });
});

// Database support for the cleanup dbtests. Each test file works in its own
// schema so it cannot collide with other suites sharing the test database,
// and drops the schema when it is done.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import pg from "pg";

const MIGRATIONS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../migrations");

/** A pool confined to a private schema, plus teardown. */
export interface TestDatabase {
  readonly pool: pg.Pool;
  /** Drops the schema and closes the pool. */
  close(): Promise<void>;
}

/** Opens a pool whose every connection uses a fresh private schema. */
export async function openTestDatabase(label: string): Promise<TestDatabase> {
  const connectionString = process.env["HAIL_TEST_DATABASE_URL"];
  assert.ok(connectionString, "HAIL_TEST_DATABASE_URL must be set");
  const schema = `hail_test_${label}_${String(process.pid)}`;
  const admin = new pg.Client({ connectionString });
  await admin.connect();
  try {
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.query(`CREATE SCHEMA ${schema}`);
  } finally {
    await admin.end();
  }
  const pool = new pg.Pool({ connectionString, max: 12, options: `-c search_path=${schema}` });
  return {
    pool,
    async close(): Promise<void> {
      await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await pool.end();
    },
  };
}

/** Applies one migration file as a single transaction, the way the runner will. */
export async function applyMigration(pool: pg.Pool, fileName: string): Promise<void> {
  const sql = await readFile(path.join(MIGRATIONS, fileName), "utf8");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(sql);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

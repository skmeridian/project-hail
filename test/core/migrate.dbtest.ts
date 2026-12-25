import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import { migrate, readMigrations } from "../../src/core/migrate.js";
import type { Migration } from "../../src/core/migrate.js";
import { openTestDb } from "./support/testDb.js";
import type { TestDb } from "./support/testDb.js";

let testDb: TestDb;

before(async () => {
  testDb = await openTestDb({ migrate: false });
});

after(async () => {
  await testDb.close();
});

async function recorded(): Promise<string[]> {
  const result = await testDb.db.query<{ name: string }>(
    "SELECT name FROM schema_migration ORDER BY applied_at, name",
  );
  return result.rows.map((row) => row.name);
}

describe("migration runner", () => {
  it("applies the shipped migrations in numeric order, and again is a no-op", async () => {
    const shipped = await readMigrations();
    assert.ok(shipped.length > 0);
    const first = await migrate(testDb.db, shipped);
    assert.deepEqual(
      first.applied,
      shipped.map((migration) => migration.name),
    );
    assert.deepEqual(first.skipped, []);
    const numbers = first.applied.map((name) => Number(name.split("_")[0]));
    assert.deepEqual(
      numbers,
      [...numbers].sort((a, b) => a - b),
    );

    const second = await migrate(testDb.db, shipped);
    assert.deepEqual(second.applied, []);
    assert.deepEqual(second.skipped, first.applied);
    await testDb.db.query("SELECT id, thread_key, lease_token, outcome FROM job LIMIT 0");
  });

  it("applies files by number whatever order they are given in, including later low numbers", async () => {
    const extra: Migration[] = [
      { name: "9100_t_c.sql", sql: "CREATE TABLE t_c (id int); INSERT INTO t_order VALUES ('c');" },
      {
        name: "9002_t_a.sql",
        sql: "CREATE TABLE t_order (name text); INSERT INTO t_order VALUES ('a');",
      },
      { name: "9010_t_b.sql", sql: "INSERT INTO t_order VALUES ('b');" },
    ];
    const result = await migrate(testDb.db, extra);
    assert.deepEqual(result.applied, ["9002_t_a.sql", "9010_t_b.sql", "9100_t_c.sql"]);
    const order = await testDb.db.query<{ name: string }>("SELECT name FROM t_order");
    assert.deepEqual(
      order.rows.map((row) => row.name),
      ["a", "b", "c"],
    );
    const late = await migrate(testDb.db, [
      ...extra,
      { name: "9005_t_late.sql", sql: "CREATE TABLE t_late (id int);" },
    ]);
    assert.deepEqual(late.applied, ["9005_t_late.sql"]);
  });

  it("applies a failing file not at all and stops, leaving earlier files applied", async () => {
    const batch: Migration[] = [
      { name: "9200_ok.sql", sql: "CREATE TABLE t_ok (id int);" },
      { name: "9201_bad.sql", sql: "CREATE TABLE t_half (id int); SELECT * FROM no_such_table;" },
      { name: "9202_never.sql", sql: "CREATE TABLE t_never (id int);" },
    ];
    await assert.rejects(migrate(testDb.db, batch), /no_such_table/);
    const names = await recorded();
    assert.ok(names.includes("9200_ok.sql"));
    assert.ok(!names.includes("9201_bad.sql"));
    assert.ok(!names.includes("9202_never.sql"));
    const tables = await testDb.db.query<{ t: string | null }>(
      "SELECT to_regclass('t_half')::text AS t",
    );
    assert.equal(tables.rows[0]?.t, null);
  });

  it("applies each file exactly once when several runners start together", async () => {
    const batch: Migration[] = [
      {
        name: "9300_once.sql",
        sql: "CREATE TABLE t_once (id int); INSERT INTO t_once VALUES (1);",
      },
      { name: "9301_twice.sql", sql: "INSERT INTO t_once VALUES (2);" },
    ];
    const results = await Promise.all(Array.from({ length: 6 }, () => migrate(testDb.db, batch)));
    assert.equal(results.flatMap((result) => result.applied).length, 2);
    const rows = await testDb.db.query<{ n: number }>("SELECT count(*)::int AS n FROM t_once");
    assert.equal(rows.rows[0]?.n, 2);
  });
});

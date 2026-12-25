import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import { connectDb } from "../../src/core/db.js";
import {
  MigrationRefusedError,
  migrate,
  migrationChecksum,
  readMigrations,
  schemaStatus,
} from "../../src/core/migrate.js";
import type { Migration } from "../../src/core/migrate.js";
import { openTestDb, testDatabaseUrl } from "./support/testDb.js";
import type { TestDb } from "./support/testDb.js";

let testDb: TestDb;
/** Everything applied so far: a run must be given every file the database records. */
let known: Migration[] = [];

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
    known = shipped;
    assert.ok(shipped.length > 0);
    assert.deepEqual(await schemaStatus(testDb.db, shipped), {
      state: "behind",
      pending: shipped.map((migration) => migration.name),
      unknown: [],
      changed: [],
    });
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
    assert.equal((await schemaStatus(testDb.db, shipped)).state, "current");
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
    const result = await migrate(testDb.db, [...extra, ...known]);
    assert.deepEqual(result.applied, ["9002_t_a.sql", "9010_t_b.sql", "9100_t_c.sql"]);
    const order = await testDb.db.query<{ name: string }>("SELECT name FROM t_order");
    assert.deepEqual(
      order.rows.map((row) => row.name),
      ["a", "b", "c"],
    );
    known = [...known, ...extra, { name: "9005_t_late.sql", sql: "CREATE TABLE t_late (id int);" }];
    const late = await migrate(testDb.db, known);
    assert.deepEqual(late.applied, ["9005_t_late.sql"]);
  });

  it("applies a failing file not at all and stops, leaving earlier files applied", async () => {
    const batch: Migration[] = [
      { name: "9200_ok.sql", sql: "CREATE TABLE t_ok (id int);" },
      { name: "9201_bad.sql", sql: "CREATE TABLE t_half (id int); SELECT * FROM no_such_table;" },
      { name: "9202_never.sql", sql: "CREATE TABLE t_never (id int);" },
    ];
    await assert.rejects(migrate(testDb.db, [...known, ...batch]), /no_such_table/);
    known = [...known, batch[0] as Migration];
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
    known = [...known, ...batch];
    const results = await Promise.all(Array.from({ length: 6 }, () => migrate(testDb.db, known)));
    assert.equal(results.flatMap((result) => result.applied).length, 2);
    const rows = await testDb.db.query<{ n: number }>("SELECT count(*)::int AS n FROM t_once");
    assert.equal(rows.rows[0]?.n, 2);
  });

  it("records a checksum per file that does not depend on line endings", async () => {
    const rows = await testDb.db.query<{ name: string; checksum: string | null }>(
      "SELECT name, checksum FROM schema_migration",
    );
    const shipped = new Map(known.map((m) => [m.name, migrationChecksum(m.sql)]));
    for (const row of rows.rows) assert.equal(row.checksum, shipped.get(row.name), row.name);
    const crlf = known.map((m) => ({ name: m.name, sql: m.sql.replace(/\r?\n/gu, "\r\n") }));
    assert.notEqual(crlf[0]?.sql, known[0]?.sql);
    assert.equal((await schemaStatus(testDb.db, crlf)).state, "current");
    assert.deepEqual((await migrate(testDb.db, crlf)).applied, []);
  });

  it("refuses to run when an applied file was edited, and changes nothing", async () => {
    const edited = known.map((m) =>
      m.name === "9300_once.sql" ? { name: m.name, sql: `${m.sql} -- edited` } : m,
    );
    const pending = { name: "9400_after_edit.sql", sql: "CREATE TABLE t_after_edit (id int);" };
    const status = await schemaStatus(testDb.db, [...edited, pending]);
    assert.equal(status.state, "changed");
    assert.deepEqual(status.changed, ["9300_once.sql"]);
    await assert.rejects(migrate(testDb.db, [...edited, pending]), (error: unknown) => {
      assert.ok(error instanceof MigrationRefusedError);
      assert.equal(error.reason, "changed");
      assert.deepEqual(error.names, ["9300_once.sql"]);
      return true;
    });
    assert.ok(!(await recorded()).includes(pending.name), "nothing is applied after a refusal");
  });

  it("refuses to run when the database is ahead of the code, and changes nothing", async () => {
    const older = known.filter((m) => m.name !== "9301_twice.sql");
    const pending = { name: "9401_after_ahead.sql", sql: "CREATE TABLE t_after_ahead (id int);" };
    const status = await schemaStatus(testDb.db, older);
    assert.equal(status.state, "ahead");
    assert.deepEqual(status.unknown, ["9301_twice.sql"]);
    await assert.rejects(migrate(testDb.db, [...older, pending]), (error: unknown) => {
      assert.ok(error instanceof MigrationRefusedError);
      assert.equal(error.reason, "ahead");
      return true;
    });
    assert.ok(!(await recorded()).includes(pending.name));
  });

  it("adopts the shipped checksum for a row recorded before checksums existed", async () => {
    await testDb.db.query("UPDATE schema_migration SET checksum = NULL WHERE name = $1", [
      "9300_once.sql",
    ]);
    assert.equal((await schemaStatus(testDb.db, known)).state, "current");
    await migrate(testDb.db, known);
    const row = await testDb.db.query<{ checksum: string | null }>(
      "SELECT checksum FROM schema_migration WHERE name = $1",
      ["9300_once.sql"],
    );
    const once = known.find((m) => m.name === "9300_once.sql");
    assert.equal(row.rows[0]?.checksum, migrationChecksum(once?.sql ?? ""));
  });

  it("holds one lock for the whole run: a second runner waits until the first has applied every file", async () => {
    const slow: Migration[] = [
      { name: "9500_slow_a.sql", sql: "CREATE TABLE t_slow (step text); SELECT pg_sleep(0.4);" },
      { name: "9501_slow_b.sql", sql: "INSERT INTO t_slow VALUES ('b');" },
    ];
    known = [...known, ...slow];
    const first = migrate(testDb.db, known);
    await new Promise((resolve) => setTimeout(resolve, 100));
    // Started while the first is inside its first file: it must see the finished run, not a half of it.
    const second = await migrate(testDb.db, known);
    assert.deepEqual(second.applied, []);
    assert.deepEqual((await first).applied, ["9500_slow_a.sql", "9501_slow_b.sql"]);
    assert.equal((await schemaStatus(testDb.db, known)).state, "current");
  });

  it("reports a database nobody migrated as behind, without creating anything", async () => {
    const empty = await openTestDb({ migrate: false });
    try {
      const status = await schemaStatus(empty.db, known);
      assert.equal(status.state, "behind");
      const table = await empty.db.query<{ t: string | null }>(
        "SELECT to_regclass('schema_migration')::text AS t",
      );
      assert.equal(table.rows[0]?.t, null, "a status read must not create the table");
    } finally {
      await empty.close();
    }
  });
});

describe("the connections a run needs", () => {
  const run = async (maxConnections: number): Promise<void> => {
    const db = connectDb({
      connectionString: testDatabaseUrl(),
      schema: testDb.schema,
      maxConnections,
    });
    try {
      await migrate(db, await readMigrations());
    } finally {
      await db.close();
    }
  };

  it("refuses a pool of one at once instead of waiting for itself", async () => {
    const started = Date.now();
    await assert.rejects(run(1), /at least two connections/u);
    assert.ok(Date.now() - started < 5_000, "it waited for a connection");
  });
});

// A migration can arrive late: its number is lower than one the database has
// already applied, because the two were merged in the other order. A new
// database then runs them by number and an existing one runs the late file
// last. Both must end with the same schema, for every file that is shipped.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import type { Queryable } from "../../src/core/db.js";
import type { Migration } from "../../src/core/migrate.js";
import { readMigrations } from "../../src/core/migrate.js";
import { openTestDb } from "./support/testDb.js";
import type { TestDb } from "./support/testDb.js";

let testDb: TestDb;
let shipped: Migration[];

before(async () => {
  testDb = await openTestDb({ migrate: false });
  shipped = await readMigrations();
});
after(async () => {
  await testDb.close();
});

/** Tables, columns, indexes and constraints as text. The order of columns may differ and does not count. */
const SCHEMA = `
  SELECT concat_ws(' ', 'column', table_name, column_name, data_type, is_nullable, column_default) AS line
    FROM information_schema.columns WHERE table_schema = current_schema()
  UNION ALL
  SELECT 'index ' || indexdef FROM pg_indexes WHERE schemaname = current_schema()
  UNION ALL
  SELECT concat_ws(' ', 'constraint', conrelid::regclass, conname, pg_get_constraintdef(oid))
    FROM pg_constraint WHERE connamespace = current_schema()::regnamespace
  ORDER BY 1`;

/** Applies a file and says whether it could be; a file that needs another one first fails. */
async function applies(tx: Queryable, migration: Migration): Promise<boolean> {
  await tx.query("SAVEPOINT file");
  try {
    await tx.query(migration.sql);
    return true;
  } catch {
    await tx.query("ROLLBACK TO SAVEPOINT file");
    return false;
  }
}

/** The schema when `late` runs after every file that does not need it. Leaves nothing behind. */
async function schemaWithLate(files: readonly Migration[], late?: Migration): Promise<string[]> {
  let lines: string[] = [];
  const undo = new Error("undo");
  await testDb.db
    .transaction(async (tx) => {
      const waiting: Migration[] = [];
      for (const file of files) {
        if (file !== late && !(await applies(tx, file))) waiting.push(file);
      }
      for (const file of late === undefined ? waiting : [late, ...waiting]) {
        assert.ok(await applies(tx, file), `${file.name} cannot be applied after the others`);
      }
      lines = (await tx.query<{ line: string }>(SCHEMA)).rows.map((row) => row.line);
      throw undo;
    })
    .catch((error: unknown) => {
      if (error !== undo) throw error;
    });
  return lines;
}

describe("a migration that arrives after a higher number was applied", () => {
  it("leaves the same schema as in numeric order, whichever shipped file it is", async () => {
    const inOrder = await schemaWithLate(shipped);
    assert.ok(inOrder.length > 100, "the schema was read");
    for (const late of shipped) {
      assert.deepEqual(await schemaWithLate(shipped, late), inOrder, `${late.name} ran late`);
    }
  });

  it("is noticed when the order would matter", async () => {
    const clash: Migration[] = [
      { name: "9001_low.sql", sql: "ALTER TABLE hold ADD COLUMN IF NOT EXISTS note text" },
      { name: "9002_high.sql", sql: "ALTER TABLE hold ADD COLUMN IF NOT EXISTS note bigint" },
    ];
    const files = [...shipped, ...clash];
    assert.notDeepEqual(await schemaWithLate(files, clash[0]), await schemaWithLate(files));
  });
});

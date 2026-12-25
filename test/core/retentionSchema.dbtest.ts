// The retention rules against the migrated schema: a rule that names a table
// or a column that does not exist would never delete anything.
import assert from "node:assert/strict";
import { after, before, it } from "node:test";

import type { SqlParam } from "../../src/core/db.js";
import type { Queryable } from "../../src/core/resourcesPg.js";
import { DEFAULT_RETENTION_DAYS, retentionRules, runRetention } from "../../src/core/retention.js";
import { PgRuntimeConfigStore } from "../../src/core/runtimeConfig.js";
import { openTestDb } from "./support/testDb.js";
import type { TestDb } from "./support/testDb.js";

const DAY_MS = 86_400_000;
const rules = retentionRules(DEFAULT_RETENTION_DAYS);

let testDb: TestDb;
const db: Queryable = {
  query: (text, values) => testDb.db.query(text, values as readonly SqlParam[] | undefined),
};
before(async () => {
  testDb = await openTestDb();
});
after(async () => {
  await testDb.close();
});

it("every retention rule runs on the migrated schema", async () => {
  assert.ok(rules.length > 0);
  for (const dryRun of [true, false]) {
    assert.deepEqual(
      await runRetention(db, rules, { dryRun }),
      rules.map(({ table }) => ({ table, rows: 0, status: "done" })),
    );
  }
});

it("deletes the audit rows of runtime settings after their time, and not before", async () => {
  const store = new PgRuntimeConfigStore(testDb.db);
  await store.set("worker.max_jobs", 2, "test");
  const pass = async (days: number): Promise<number | undefined> => {
    const now = (): Date => new Date(Date.now() + days * DAY_MS);
    const results = await runRetention(db, rules, { now });
    return results.find(({ table }) => table === "runtime_config_audit")?.rows;
  };
  const keep = DEFAULT_RETENTION_DAYS.audit ?? 0;
  assert.equal(await pass(keep - 1), 0);
  assert.equal((await store.audit()).length, 1);
  assert.equal(await pass(keep + 1), 1);
  assert.equal((await store.audit()).length, 0);
  assert.equal(await store.get("worker.max_jobs"), 2, "the setting itself stays");
});

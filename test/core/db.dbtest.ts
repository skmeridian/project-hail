import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import { classifyDbError } from "../../src/core/dbErrors.js";
import { openTestDb } from "./support/testDb.js";
import type { TestDb } from "./support/testDb.js";

const skip = process.env["HAIL_TEST_DATABASE_URL"] === undefined;

describe("a connection lost inside an open transaction", { skip, timeout: 30_000 }, () => {
  let testDb: TestDb;
  before(async () => {
    testDb = await openTestDb();
  });
  after(async () => {
    await testDb.close();
  });

  it("fails that transaction while no statement runs, not the process, and the pool goes on", async () => {
    const { db } = testDb;
    let lost: unknown;
    const transaction = db.transaction(async (tx) => {
      const { rows } = await tx.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      await db.query("SELECT pg_terminate_backend($1)", [rows[0]?.pid ?? 0]);
      // The loss arrives while this transaction waits for something else.
      await new Promise((resolve) => setTimeout(resolve, 200));
      await tx.query("SELECT 1").catch((error: unknown) => {
        lost = error;
        throw error;
      });
    });
    await assert.rejects(transaction);
    assert.notEqual(classifyDbError(lost), "other", "a lost connection, which callers may retry");
    assert.deepEqual((await db.query("SELECT 1 AS one")).rows, [{ one: 1 }]);
  });
});

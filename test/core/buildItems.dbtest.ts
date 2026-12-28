import { after, before, describe, it } from "node:test";

import { createPgBuildItemStore } from "../../src/core/buildItemsPg.js";
import { runBuildItemContract } from "./buildItems.contract.js";
import { openTestDb } from "./support/testDb.js";
import type { TestDb } from "./support/testDb.js";

/**
 * The same contract as the memory store, against Postgres.
 * Needs HAIL_TEST_DATABASE_URL. Not part of the default unit run.
 */
describe("postgres build items", () => {
  let db: TestDb;

  before(async () => {
    db = await openTestDb();
  });

  after(async () => {
    await db.close();
  });

  it("follows the store contract", async () => {
    await runBuildItemContract(createPgBuildItemStore(db.db));
  });
});

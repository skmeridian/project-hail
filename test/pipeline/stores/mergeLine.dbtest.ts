import { after, before, beforeEach, describe } from "node:test";

import { unfenced } from "../../../src/core/ownershipFence.js";
import { PgMergeLineStore } from "../../../src/pipeline/stores/index.js";
import { openTestDb } from "../../core/support/testDb.js";
import type { TestDb } from "../../core/support/testDb.js";
import { mergeLineSuite } from "./mergeLineSuite.js";

describe("the merge line on Postgres", () => {
  let scratch: TestDb;
  before(async () => {
    scratch = await openTestDb();
  });
  after(async () => {
    await scratch.close();
  });
  beforeEach(async () => {
    await scratch.db.query("TRUNCATE effect");
  });
  const fence = unfenced("store tests without an owner");
  mergeLineSuite(() => new PgMergeLineStore(scratch.db, { fence }));
});

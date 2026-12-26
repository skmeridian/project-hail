import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import { readMigrations } from "../../src/core/migrate.js";
import { openTestDb } from "./support/testDb.js";
import type { TestDb } from "./support/testDb.js";

describe("migration 182", () => {
  let scratch: TestDb;
  before(async () => {
    scratch = await openTestDb();
  });
  after(() => scratch.close());

  it("removes a queued job of the kind that is gone, and nothing else", async () => {
    await scratch.db.query(
      `INSERT INTO job (kind, dedupe_key, thread_key, state, finished_at) VALUES
         ('run.cleanup-workspace', 'a', 'octo-org/widgets#1', 'queued', NULL),
         ('run.cleanup-workspace', 'b', 'octo-org/widgets#2', 'failed', now()),
         ('run.merge', 'c', 'octo-org/widgets#1', 'queued', NULL)`,
    );
    const file = (await readMigrations()).find(({ name }) => name.startsWith("182_"));
    assert.ok(file);
    await scratch.db.query(file.sql);
    const { rows } = await scratch.db.query("SELECT dedupe_key FROM job ORDER BY 1");
    assert.deepEqual(rows, [{ dedupe_key: "b" }, { dedupe_key: "c" }]);
  });
});

import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { PgRuntimeConfigStore } from "../../src/core/runtimeConfig.js";
import { readSiteTree, resetSiteTree } from "../../src/core/siteTree.js";
import { openTestDb } from "./support/testDb.js";
import type { TestDb } from "./support/testDb.js";

let testDb: TestDb;
before(async () => {
  testDb = await openTestDb();
});
after(async () => {
  await testDb.close();
});

describe("resetSiteTree", () => {
  it("serializes concurrent resets, raises revision and writes audit rows", async () => {
    await testDb.db.query("TRUNCATE runtime_config, runtime_config_audit RESTART IDENTITY");
    const store = new PgRuntimeConfigStore(testDb.db);
    await store.set("site.settings", { version: 1, revision: 3, changes: [] }, "operator");
    const revisions = await Promise.all([
      resetSiteTree(testDb.db, "operator"),
      resetSiteTree(testDb.db, "operator"),
    ]);
    assert.deepEqual(revisions.map(({ revision }) => revision).sort(), [4, 5]);
    assert.deepEqual(await store.get("site.settings"), { version: 1, revision: 5, changes: [] });
    const audit = await store.audit("site.settings");
    assert.equal(audit.length, 3);
    assert.deepEqual(audit[0]?.oldValue, { version: 1, revision: 4, changes: [] });
    assert.deepEqual(audit[0]?.newValue, { version: 1, revision: 5, changes: [] });
  });

  it("does not take a row that holds nothing for a missing one", async () => {
    await testDb.db.query("DELETE FROM runtime_config WHERE key = 'site.settings'");
    assert.deepEqual(await readSiteTree(testDb.db), { state: "none" });
    await testDb.db.query(
      "INSERT INTO runtime_config (key, value) VALUES ('site.settings', 'null'::jsonb)",
    );
    assert.deepEqual(await readSiteTree(testDb.db), { state: "unreadable" });
    await testDb.db.query("DELETE FROM runtime_config WHERE key = 'site.settings'");
  });

  it("takes away what nobody can read, with a revision above every earlier one", async () => {
    const store = new PgRuntimeConfigStore(testDb.db);
    for (const [bad, least] of [
      [{ version: 2, revision: 9, changes: "odd" }, 10],
      ["odd", 1_000_000_000],
    ] as const) {
      await store.set("site.settings", bad, "operator");
      assert.deepEqual(await readSiteTree(testDb.db), { state: "unreadable" });
      const { revision, removed } = await resetSiteTree(testDb.db, "operator");
      assert.equal(removed, null);
      assert.ok(revision >= least);
      const tree = { revision, changes: [] };
      assert.deepEqual(await readSiteTree(testDb.db), { state: "tree", tree });
    }
  });
});

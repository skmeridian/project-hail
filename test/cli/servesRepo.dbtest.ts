import assert from "node:assert/strict";
import { after, before, it } from "node:test";

import { servesRepo } from "../../src/cli/compose/serve.js";
import { parseConfig } from "../../src/config/parse.js";
import { unfenced } from "../../src/core/ownershipFence.js";
import { PgThreadStore } from "../../src/core/threads.js";
import { minimal } from "../config/fixtures.js";
import { openTestDb } from "../core/support/testDb.js";
import type { TestDb } from "../core/support/testDb.js";

let testDb: TestDb;
before(async () => {
  testDb = await openTestDb();
});
after(async () => {
  await testDb.close();
});

it("takes events of a configured repository, and of a renamed one whose id is known", async () => {
  await testDb.db.query("TRUNCATE thread, repo_name");
  const config = parseConfig(minimal());
  const slug = Object.keys(config.repos)[0] ?? "";
  const threads = new PgThreadStore(testDb.db, { fence: unfenced("a test without an owner") });
  await threads.ensure(`${slug}#7`, slug, 7, "11");
  const current = { known: () => config, reread: () => Promise.resolve(config) };
  const serves = servesRepo(current, testDb.db);
  const asked = (repo: string, id?: string, forgeId = config.default_forge) =>
    serves({ forgeId, slug: repo, ...(id === undefined ? {} : { id }) });

  assert.equal(await asked(slug), true);
  assert.equal(await asked(slug.toUpperCase()), true);
  assert.equal(await asked("octo-org/renamed", "11"), true);
  assert.equal(await asked("octo-org/renamed", "12"), false, "another repository");
  assert.equal(await asked("octo-org/renamed"), false, "no id");
  // Ids of two code hosts are not comparable, and a slug is configured for one of them.
  assert.equal(await asked("octo-org/renamed", "11", "elsewhere"), false);
  assert.equal(await asked(slug, undefined, "elsewhere"), false);
});

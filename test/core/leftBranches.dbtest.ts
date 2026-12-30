import assert from "node:assert/strict";
import { after, before, it } from "node:test";

import { createPgBuildItemStore } from "../../src/core/buildItemsPg.js";
import type { BuildItemInsert } from "../../src/core/buildItems.js";
import { PgLeftBranches } from "../../src/core/leftBranches.js";
import { openTestDb } from "./support/testDb.js";
import type { TestDb } from "./support/testDb.js";

const COMMIT = "a".repeat(40);
const REPOS = [{ forgeId: "main", slug: "Octo-Org/Widgets" }];
const LATER = new Date(Date.now() + 60_000);

let scratch: TestDb;
before(async () => (scratch = await openTestDb()));
after(() => scratch.close());

it("lists the ended builds with a branch and no pull request until their end is known", async () => {
  const items = createPgBuildItemStore(scratch.db);
  const row = (issue: number, more: Partial<BuildItemInsert> = {}): BuildItemInsert => ({
    ...{ forge: "main", repoId: "11", repo: "octo-org/widgets", issue, state: "stopped" },
    ...{ branch: `hail/issue-${String(issue)}`, resultAt: new Date() },
    result: { commit: COMMIT, planDigest: "b".repeat(64), base: "c".repeat(40) },
    ...more,
  });
  await items.insert(row(1));
  await items.insert(row(2, { state: "done" }));
  await items.insert(row(3, { pullNumber: 30 }));
  await items.insert(row(4, { branch: null }));
  await items.insert(row(5, { result: null, resultAt: null }));
  await items.insert(row(6, { repo: "octo-org/gadgets", repoId: "12" }));
  await items.insert(row(7, { state: "waiting" }));

  const store = new PgLeftBranches(scratch.db);
  const due = async (before = LATER, most = 20): Promise<number[]> =>
    (await store.due(REPOS, before, most)).map(({ issue }) => issue);
  assert.deepEqual(await due(new Date(0)), [], "they ended only now");
  const [first, second] = await store.due(REPOS, LATER, 20);
  assert.ok(first !== undefined && second !== undefined);
  assert.deepEqual([first.issue, second.issue, first.commit], [1, 2, COMMIT]);

  // Looked at in vain: the others come first.
  await store.note(first, null);
  assert.deepEqual(await due(LATER, 1), [2]);
  assert.deepEqual(await due(), [2, 1]);
  await store.note(first, "removed");
  assert.deepEqual(await due(), [2]);
  await store.note(first, null);
  assert.deepEqual(await due(), [2], "an end is final");
});

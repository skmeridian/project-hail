// What a pull request that Hail built has spent, against the migrated schema.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import type { SqlParam } from "../../src/core/db.js";
import { unfenced } from "../../src/core/ownershipFence.js";
import { PgThreadStore } from "../../src/core/threads.js";
import { createUsageLedger } from "../../src/core/usageStore.js";
import { formatIssueThreadKey } from "../../src/util/threadKey.js";
import { openTestDb } from "./support/testDb.js";
import type { TestDb } from "./support/testDb.js";

const REPO = "octo-org/widgets";
const PULL = `${REPO}#31`;
const at = (hour: number) => new Date(Date.UTC(2031, 2, 4, hour));

let testDb: TestDb;

before(async () => {
  testDb = await openTestDb();
});
after(async () => {
  await testDb.close();
});
beforeEach(async () => {
  await testDb.db.query("TRUNCATE thread, usage_ledger, build_item CASCADE");
});

const ledger = () =>
  createUsageLedger(
    { query: (text, values) => testDb.db.query(text, values as readonly SqlParam[] | undefined) },
    "main",
  );

/** One run of `threadKey` that holds `tokens`. */
async function spend(threadKey: string, tokens: number, hour: number, role: string): Promise<void> {
  await ledger().reserve({
    ...{ runId: `${threadKey}/${String(hour)}`, threadKey, repo: REPO, role, runner: "alpha" },
    ...{ model: null, round: 1, headSha: null, estimatedTokens: tokens },
    ...{ at: at(hour), expiresAt: at(hour + 1) },
  });
}
async function built(
  repoId: string,
  issue: number,
  pull: number | null,
  opted: Date | null,
  forge = "main",
) {
  await testDb.db.query(
    `INSERT INTO build_item (forge, repo_id, repo, issue, state, pull_number, opted_at)
     VALUES ($6, $1, $2, $3, 'open', $4, $5)`,
    [repoId, REPO, issue, pull, opted, forge],
  );
}
const issueKey = (issue: number, repoId = "42") => formatIssueThreadKey("main", repoId, issue);

describe("the budget of a pull request that Hail built", () => {
  beforeEach(async () => {
    const threads = new PgThreadStore(testDb.db, { fence: unfenced("usage of a build") });
    await threads.ensure(PULL, REPO, 31, "42");
    await built("42", 12, 31, at(5));
    await spend(issueKey(12), 1000, 3, "build");
    await spend(issueKey(12), 100, 5, "plan");
    await spend(issueKey(12), 20, 6, "build");
    await spend(PULL, 3, 7, "fix");
  });

  it("holds the planning and building of its own round, and no round of fixing for it", async () => {
    const { tokens, agentRuns, rounds } = await ledger().totals({ threadKey: PULL });
    assert.deepEqual([tokens, agentRuns, rounds], [123, 3, 1]);
    const role = await ledger().totals({ threadKey: PULL, role: "fix" });
    assert.equal(role.tokens, 3);
    const late = await ledger().totals({ threadKey: PULL, since: at(6) });
    assert.equal(late.tokens, 23);
  });

  it("holds nothing of another issue, repository or pull request", async () => {
    await built("42", 13, 32, at(1));
    await built("77", 12, 31, at(1));
    await spend(issueKey(13), 5000, 8, "build");
    await spend(issueKey(12, "77"), 7000, 8, "build");
    assert.equal((await ledger().totals({ threadKey: PULL })).tokens, 123);
  });

  it("holds nothing of a repository with the same id on another code host", async () => {
    await built("42", 12, 31, at(1), "second");
    await spend(formatIssueThreadKey("second", "42", 12), 9000, 8, "build");
    assert.equal((await ledger().totals({ threadKey: PULL })).tokens, 123);
    // The other way round: the pull request there has its own build and not the one here.
    const threads = new PgThreadStore(testDb.db, { fence: unfenced("usage of a build") });
    await threads.ensure(`${PULL}@second`, REPO, 31, "42");
    assert.equal((await ledger().totals({ threadKey: `${PULL}@second` })).tokens, 9000);
  });

  it("counts every run once in the sums over a repository and a day", async () => {
    assert.equal((await ledger().totals({ repo: REPO })).tokens, 1123);
    assert.equal((await ledger().totals({})).tokens, 1123);
    const issue = await ledger().totals({ threadKey: issueKey(12) });
    assert.equal(
      issue.tokens,
      1120,
      "the issue has its own runs and not those of the pull request",
    );
    const keys = (await ledger().byThread({})).map(({ key, tokens }) => [key, tokens]);
    assert.deepEqual(keys, [
      [issueKey(12), 1120],
      [PULL, 3],
    ]);
  });

  it("holds the whole build when the time of the opt-in is not known", async () => {
    await testDb.db.query("UPDATE build_item SET opted_at = NULL");
    assert.equal((await ledger().totals({ threadKey: PULL })).tokens, 1123);
  });
});

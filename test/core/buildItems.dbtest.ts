import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import type { SqlParam } from "../../src/core/db.js";
import type { Queryable } from "../../src/core/resourcesPg.js";
import { createPgBuildItemStore } from "../../src/core/buildItemsPg.js";
import { leaveSlot } from "../../src/core/buildSlot.js";
import { runBuildItemContract } from "./buildItems.contract.js";
import { DEFAULT_RETENTION_DAYS, retentionRules, runRetention } from "../../src/core/retention.js";
import { formatIssueThreadKey } from "../../src/util/threadKey.js";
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

  it("saves line places without revising rows and clears only this repository", async () => {
    const store = createPgBuildItemStore(db.db);
    const repo = { forge: "github", repoId: "places-repo", repo: "octo-org/widgets" };
    const other = { ...repo, repoId: "other-places-repo" };
    for (const [target, issue] of [
      [repo, 1],
      [repo, 2],
      [other, 1],
    ] as const)
      await store.insert({ ...target, issue, state: "waiting" });
    const before = await store.get({ ...repo, issue: 1 });
    assert.ok(before);
    await store.savePlaces(
      repo,
      new Map([
        [1, 1],
        [2, 2],
      ]),
    );
    const placed = await store.get({ ...repo, issue: 1 });
    assert.ok(placed);
    assert.equal(placed.place, 1);
    assert.equal(placed.revision, before.revision);
    await store.savePlaces(repo, new Map([[2, 1]]));
    assert.equal((await store.get({ ...repo, issue: 1 }))?.place, null);
    assert.equal((await store.get({ ...repo, issue: 2 }))?.place, 1);
    assert.equal((await store.get({ ...other, issue: 1 }))?.place, null);
  });

  it("allows at most one planning or building row per repository", async () => {
    const store = createPgBuildItemStore(db.db);
    const first = {
      forge: "github",
      repoId: "one-slot-repo",
      repo: "octo-org/widgets",
      issue: 301,
    };
    const second = { ...first, issue: 302 };
    assert.deepEqual(await store.insert({ ...first, state: "waiting" }), { outcome: "inserted" });
    assert.deepEqual(await store.insert({ ...second, state: "waiting" }), { outcome: "inserted" });
    assert.equal(await store.compareAndSet(first, "waiting", 0, "planning"), true);
    assert.equal(await store.compareAndSet(first, "planning", 1, "building"), true);
    assert.equal(await store.compareAndSet(second, "waiting", 0, "planning"), false);
  });

  it("deletes eligible parts with or without their parent, and keeps a parent with a live part", async () => {
    const old = "now() - interval '3 years'";
    const insert = (
      issue: number,
      state: string,
      parent: number | null,
      part: number | null,
      issueState: string,
    ) =>
      db.db.query(
        `INSERT INTO build_item (forge, repo_id, repo, issue, state, parent_issue, part, issue_state, issue_read_at, updated_at)
         VALUES ('github', 'retention-repo', 'octo-org/widgets', $1, $2, $3, $4, $5, now(), ${old})`,
        [issue, state, parent, part, issueState],
      );
    await insert(101, "stopped", null, null, "closed");
    await insert(102, "waiting", 101, 1, "open");
    await insert(103, "done", 101, 2, "closed");
    await insert(104, "done", 999, 1, "closed");
    await insert(105, "stopped", null, null, "closed");
    await insert(106, "done", 105, 1, "closed");
    // A finished part stays while its parent is still at work, whatever its age.
    await insert(110, "waiting", null, null, "open");
    await insert(111, "done", 110, 1, "closed");
    const queryable: Queryable = {
      query: (text, values) => db.db.query(text, values as SqlParam[] | undefined),
    };
    const rules = retentionRules(DEFAULT_RETENTION_DAYS);
    const first = await runRetention(queryable, rules, { now: () => new Date() });
    assert.equal(first.find((result) => result.table === "build_item")?.rows, 3);
    const kept = await db.db.query<{ readonly issue: number }>(
      "SELECT issue FROM build_item WHERE repo_id = 'retention-repo' ORDER BY issue",
    );
    assert.deepEqual(
      kept.rows,
      [101, 102, 105, 110, 111].map((issue) => ({ issue })),
    );
    const second = await runRetention(queryable, rules, { now: () => new Date() });
    assert.equal(second.find((result) => result.table === "build_item")?.rows, 1);
    await db.db.query("DELETE FROM build_item WHERE repo_id = 'retention-repo'");
  });

  it("frees the planning slot and queues the next look together, or does neither", async () => {
    const store = createPgBuildItemStore(db.db);
    const row = (issue: number) => ({
      forge: "github",
      repoId: "slot-repo",
      repo: "octo-org/widgets",
      issue,
    });
    const look = (
      issue: number,
      threadKey = formatIssueThreadKey("github", "slot-repo", issue),
    ) => ({
      kind: "run.build-look" as const,
      dedupeKey: `slot-look-${String(issue)}`,
      threadKey,
      payload: { issue, repoKey: "octo-org/widgets" },
    });
    const queued = async () =>
      (
        await db.db.query<{ readonly key: string }>(
          "SELECT dedupe_key AS key FROM job WHERE dedupe_key LIKE 'slot-look-%' ORDER BY 1",
        )
      ).rows.map((job) => job.key);
    for (const issue of [1, 2]) await store.insert({ ...row(issue), state: "waiting" });
    assert.equal(await store.compareAndSet(row(1), "waiting", 0, "planning"), true);

    // The job cannot be queued: the row stays where it was.
    await assert.rejects(
      leaveSlot(db.db, {
        from: "planning",
        key: row(1),
        revision: 1,
        to: "ready",
        next: look(2, ""),
        enqueueId: "slot-a",
      }),
    );
    // Nor can a job that does not say which repository it counts for.
    await assert.rejects(
      leaveSlot(db.db, {
        from: "planning",
        key: row(1),
        revision: 1,
        to: "ready",
        next: { ...look(2), payload: { issue: 2 } },
        enqueueId: "slot-c",
      }),
      /repoKey/u,
    );
    assert.equal((await store.get(row(1)))?.state, "planning");
    assert.deepEqual(await queued(), []);

    // A late answer: nothing moves and nothing is queued.
    const late = {
      key: row(1),
      from: "planning" as const,
      to: "ready" as const,
      next: look(2),
      enqueueId: "slot-b",
    };
    assert.equal(await leaveSlot(db.db, { ...late, revision: 0 }), false);
    assert.deepEqual(await queued(), []);

    assert.equal(await store.compareAndSet(row(2), "waiting", 0, "planning"), false);
    assert.equal(await leaveSlot(db.db, { ...late, revision: 1 }), true);
    assert.deepEqual(await queued(), ["slot-look-2"]);
    assert.equal(await store.compareAndSet(row(2), "waiting", 0, "planning"), true);
    // Said twice: the row has moved on, and there is still one job.
    assert.equal(await leaveSlot(db.db, { ...late, revision: 1 }), false);
    assert.deepEqual(await queued(), ["slot-look-2"]);

    await store.insert({
      ...row(3),
      state: "opening",
      pullNumber: 7,
      branch: "hail/issue-3",
      marker: "m",
    });
    const opening = {
      from: "opening" as const,
      key: row(3),
      to: "open" as const,
      next: look(3),
      enqueueId: "slot-open-3",
    };
    assert.equal(await leaveSlot(db.db, { ...opening, revision: 1 }), false);
    assert.equal((await store.get(row(3)))?.state, "opening");
    assert.deepEqual(await queued(), ["slot-look-2"]);
    assert.equal(
      await leaveSlot(db.db, {
        ...opening,
        revision: 0,
        patch: { nextTryAt: null },
      }),
      true,
    );
    assert.equal((await store.get(row(3)))?.state, "open");
    assert.deepEqual(await queued(), ["slot-look-2", "slot-look-3"]);
  });

  it("gives the last free place to one of two saved builds", async () => {
    const store = createPgBuildItemStore(db.db);
    const row = (issue: number) => ({
      ...{ forge: "github", repoId: "place-repo", repo: "octo-org/widgets", issue },
    });
    for (const issue of [1, 2, 3]) await store.insert({ ...row(issue), state: "ready" });
    const take = (issue: number, listed: readonly number[], most: number) =>
      leaveSlot(db.db, {
        ...{ key: row(issue), revision: 0, from: "ready", to: "opening", next: null },
        ...{ enqueueId: `place-${String(issue)}`, room: { listed, most } },
        patch: { branch: `hail/issue-${String(issue)}`, marker: `m${String(issue)}` },
      });
    // Both saw one of two places free: number 9 is on the code host already.
    const taken = await Promise.all([take(1, [9], 2), take(2, [9], 2)]);
    assert.deepEqual(taken.slice().sort(), [false, true]);
    const states = await Promise.all([1, 2].map(async (n) => (await store.get(row(n)))?.state));
    assert.deepEqual(states.slice().sort(), ["opening", "ready"]);
    assert.equal(await take(3, [9], 3), true);
  });
});

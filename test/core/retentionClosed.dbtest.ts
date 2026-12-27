// Forgetting closed pull requests, on the migrated schema.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import type { SqlParam } from "../../src/core/db.js";
import { PgHoldStore } from "../../src/core/holds.js";
import type { Queryable } from "../../src/core/resourcesPg.js";
import {
  ANSWERED_KINDS,
  DEFAULT_RETENTION_DAYS,
  retentionRules,
  runRetention,
} from "../../src/core/retention.js";
import { unfenced } from "../../src/core/ownershipFence.js";
import { PgThreadStore } from "../../src/core/threads.js";
import { openTestDb } from "./support/testDb.js";
import type { TestDb } from "./support/testDb.js";

const rules = retentionRules(DEFAULT_RETENTION_DAYS);
const SHA = "a".repeat(40);

/** One row of today per table that has something to forget about the thread `$1`: only the closing decides. */
const ROWS: Readonly<Record<string, string>> = {
  thread_wait: "INSERT INTO thread_wait (thread_key, head, reason) VALUES ($1, 'h', 'ci')",
  hold: `INSERT INTO hold (thread_key, id, reason, placed_by_id, placed_by_login, lifted_by_id, lifted_at)
         VALUES ($1, 'comment:1', 'held by command', 'u-1', 'octo-maintainer', 'u-1', now())`,
  effect: "INSERT INTO effect (thread_key, kind, key) VALUES ($1, 'notice', 'k')",
  retry_budget:
    "INSERT INTO retry_budget (thread_key, step, counter, used) VALUES ($1, 's', 'claim', 1)",
  opt_in: "INSERT INTO opt_in (thread_key, shadow, opted_in_at) VALUES ($1, false, now())",
  limit_grant: `INSERT INTO limit_grant (thread_key, shadow, comment_id, head, granted_by_id, granted_by_login, write_id)
                VALUES ($1, false, 'c', 'h', 'u-1', 'octo-maintainer', 'w')`,
  command_consent:
    "INSERT INTO command_consent (thread_key, shadow, stale, generation) VALUES ($1, false, false, 1)",
  verdict: `INSERT INTO verdict (id, thread_key, shadow, seq, head_sha, source, verdict, cycle, detail)
            VALUES (gen_random_uuid(), $1, false, 1, 'h', 'internal', 'pass', 1, '{}')`,
  shadow_commit: `INSERT INTO shadow_commit (thread_key, head_sha, parent_sha, remote_sha, sha256, bundle, created_at)
                  VALUES ($1, '${SHA}', '${SHA}', '${SHA}', 's', 'x', now())`,
  shadow_patch: `INSERT INTO shadow_patch (thread_key, head_sha, parent_sha, remote_sha, files, file_count, created_at)
                 VALUES ($1, '${SHA}', '${SHA}', '${SHA}', '[]', 0, now())`,
  shadow_decision: `INSERT INTO shadow_decision (thread_key, head_sha, commit_sha, outcome, detail, first_at, decided_at)
                    VALUES ($1, '${"b".repeat(64)}', '${"b".repeat(64)}', 'undecided', '{}', now(), now())`,
  breaker:
    "INSERT INTO breaker (scope, scope_id, reason, opened_at) VALUES ('thread', $1, 'manual', now())",
};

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
beforeEach(async () => {
  for (const table of [
    "thread",
    "job",
    "agent_run",
    "resource",
    ...Object.keys(ROWS),
    ...Object.keys(LASTING),
  ]) {
    await testDb.db.query(`DELETE FROM ${table}`);
  }
});

/** A pull request with a row in every table, closed so many days ago; null: open. */
async function known(pr: number, closedDaysAgo: number | null): Promise<string> {
  const key = `octo-org/widgets#${String(pr)}`;
  await testDb.db.query(
    `INSERT INTO thread (thread_key, repo, pr, repo_id, cycle, closed_at)
     VALUES ($1, 'octo-org/widgets', $2::int, 'r-1', 3, now() - $3::int * interval '1 day')`,
    [key, pr, closedDaysAgo],
  );
  for (const sql of Object.values(ROWS)) await testDb.db.query(sql, [key]);
  return key;
}

const forget = async (dryRun = false, by = rules): Promise<number | undefined> => {
  const results = await runRetention(db, by, { dryRun });
  assert.deepEqual(
    results.filter(({ status }) => status !== "done"),
    [],
  );
  return results.find(({ table }) => table === "thread")?.rows;
};
/** A hold in force, and what the limits count: these stay. */
const LASTING: Readonly<Record<string, string>> = {
  hold: `INSERT INTO hold (thread_key, id, reason, placed_by_id, placed_by_login)
         VALUES ($1, 'comment:2', 'held by command', 'u-1', 'octo-maintainer')`,
  step_budget: `INSERT INTO step_budget (thread_key, shadow, step, head, used)
                VALUES ($1, false, 'fix-run', 'h', 8)`,
  loop_start:
    "INSERT INTO loop_start (thread_key, shadow, started_at) VALUES ($1, false, now() - interval '1 year')",
  limit_grant: `INSERT INTO limit_grant (thread_key, shadow, comment_id, head, granted_by_id, granted_by_login,
                                         write_id, used_limit, used_amount, used_history, used_at, use_write_id)
                VALUES ($1, false, 'spent', 'h', 'u-1', 'octo-maintainer', 'w', 'fix.max_rounds_per_pr', 1, 3, now(), 'u')`,
  effect: `INSERT INTO effect (thread_key, kind, key, head, state, detail, created_at)
           VALUES ($1, 'fix-push', 'h2', 'h2', 'confirmed', '{"startHead": "h"}', now() - interval '1 year')`,
  work_log: `INSERT INTO work_log (thread_key, kind, started_at, ended_at)
             VALUES ($1, 'sum', now() - interval '300 days', now() - interval '299 days')`,
  conflict_try: `INSERT INTO conflict_try (thread_key, shadow, head, base, files)
                 VALUES ($1, false, '', '', '[{"path": ""}]')`,
};

const left = async (table: string, column = "thread_key"): Promise<unknown[]> => {
  const rows = await testDb.db.query(`SELECT ${column} AS key FROM ${table} ORDER BY 1`);
  return rows.rows.map((row) => row["key"]);
};

describe("forgetting closed pull requests", () => {
  it("covers every table with a thread key, or the table has a rule that does not need the thread", async () => {
    const found = await testDb.db.query(
      `SELECT table_name AS name FROM information_schema.columns
       WHERE table_schema = current_schema() AND column_name = 'thread_key'`,
    );
    const here = new Set(["thread", ...Object.keys(ROWS), ...Object.keys(LASTING)]);
    for (const name of found.rows.map((row) => String(row["name"]))) {
      const own = rules.find(({ table }) => table === name);
      assert.ok(
        here.has(name) || (own !== undefined && own.pullRequest !== "must-be-closed"),
        name,
      );
    }
  });

  it("keeps an act of unknown outcome, forgets a confirmed one, and does not come back for it", async () => {
    const gone = await known(1, 400);
    for (const state of ["attempted", "confirmed"]) {
      await testDb.db.query(
        `INSERT INTO effect (thread_key, kind, key, state, created_at)
         VALUES ($1, 'merge', $2, $2, now() - interval '1 year')`,
        [gone, state],
      );
    }
    assert.equal(await forget(), 1);
    const { rows } = await testDb.db.query("SELECT thread_key, state FROM effect");
    assert.deepEqual(rows, [{ thread_key: gone, state: "attempted" }]);
    assert.equal(await forget(), 0);
  });

  for (const [rule, closedDaysAgo] of [
    ["effect", 100],
    ["thread", 400],
  ] as const) {
    it(`keeps which words of people were acted on, by the rule for ${rule}`, async () => {
      const by = retentionRules({ ...DEFAULT_RETENTION_DAYS, effect: 90 });
      const key = await known(1, closedDaysAgo);
      for (const kind of [...ANSWERED_KINDS, "approval", "review-cleared"]) {
        await testDb.db.query(
          `INSERT INTO effect (thread_key, kind, key, state, created_at)
           VALUES ($1, $2, 'old', 'confirmed', now() - interval '1 year')`,
          [key, kind],
        );
      }
      assert.equal(await forget(false, by), rule === "thread" ? 1 : 0);
      const { rows } = await testDb.db.query("SELECT kind FROM effect WHERE key = 'old'");
      assert.deepEqual(rows.map((row) => String(row["kind"])).sort(), [...ANSWERED_KINDS].sort());
      assert.equal(await forget(false, by), 0, "what stays is not looked at again");
    });
  }

  it("empties one that was closed long ago, once, and touches nothing of others", async () => {
    const gone = await known(1, 181);
    const kept = [await known(2, 179), await known(3, null)];
    await testDb.db.query(
      "INSERT INTO breaker (scope, scope_id, reason, opened_at) VALUES ('repo', 'octo-org/widgets', 'manual', now())",
    );
    assert.equal(await forget(true), 1);
    assert.deepEqual(await left("hold"), [gone, ...kept], "a dry run deletes nothing");
    assert.equal(await forget(), 1);
    for (const table of Object.keys(ROWS)) {
      const repo = table === "breaker" ? ["octo-org/widgets"] : [];
      const column = table === "breaker" ? "scope_id" : "thread_key";
      assert.deepEqual(await left(table, column), [...repo, ...kept], table);
    }
    const rows = await testDb.db.query("SELECT cycle, phase, head_sha FROM thread ORDER BY pr");
    assert.deepEqual(rows.rows[0], { cycle: 0, phase: "idle", head_sha: null });
    assert.equal(rows.rows[1]?.["cycle"], 3);
    assert.equal(await forget(), 0, "nothing is left to forget");
  });

  it("keeps a hold in force and what the limits count, through a rename and a new opening", async () => {
    const key = await known(1, 181);
    for (const sql of Object.values(LASTING)) await testDb.db.query(sql, [key]);
    assert.equal(await forget(), 1);
    const names = await testDb.db.query(
      "SELECT granted_by_id AS id, granted_by_login AS login, head FROM limit_grant",
    );
    assert.deepEqual(names.rows, [{ id: "", login: "", head: "h" }], "without the person");
    assert.equal(await forget(), 0, "what stays is not looked at again");

    const threads = new PgThreadStore(testDb.db, { fence: unfenced("retention tests") });
    const renamed = "octo-org/sprockets#1";
    const thread = await threads.ensure(renamed, "octo-org/sprockets", 1, "r-1");
    await threads.setClosed(renamed, false);
    assert.equal(thread.cycle, 0);
    assert.deepEqual(await left("thread"), [renamed]);
    for (const table of Object.keys(LASTING)) assert.deepEqual(await left(table), [renamed], table);
    const holds = await new PgHoldStore(testDb.db, { fence: unfenced("retention tests") }).active(
      renamed,
    );
    assert.deepEqual(
      holds.map(({ id }) => id),
      ["comment:2"],
    );
  });

  it("keeps an acceptance of a lost base change while the pull request is open", async () => {
    const key = await known(4, null);
    await testDb.db.query(
      `INSERT INTO effect (thread_key, kind, key, state, detail, created_at)
       VALUES ($1, 'base-loss-accepted', 'c:m', 'confirmed',
               '{"by":"u-alice","merge":"m","paths":["src/a.ts"]}', now() - interval '1 year')`,
      [key],
    );
    assert.equal(await forget(), 0);
    const { rows } = await testDb.db.query(
      "SELECT kind FROM effect WHERE thread_key = $1 AND kind = 'base-loss-accepted'",
      [key],
    );
    assert.deepEqual(rows, [{ kind: "base-loss-accepted" }]);
  });

  it("forgets the commands of a pull request Hail never took up", async () => {
    const sql = ROWS["command_consent"] ?? "";
    for (const key of ["octo-org/widgets#8", "octo-org/widgets#9"])
      await testDb.db.query(sql, [key]);
    await testDb.db.query(
      "UPDATE command_consent SET updated_at = now() - interval '181 days' WHERE thread_key LIKE '%8'",
    );
    await forget();
    assert.deepEqual(await left("command_consent"), ["octo-org/widgets#9"]);
  });

  const busy: Readonly<Record<string, string>> = {
    "a waiting job": "INSERT INTO job (kind, dedupe_key, thread_key) VALUES ('route', 'k', $1)",
    "a job that ended today": `INSERT INTO job (kind, dedupe_key, thread_key, state, finished_at)
                               VALUES ('comment', 'k', $1, 'done', now())`,
    "a running agent": `INSERT INTO agent_run (id, job_id, thread_key, shadow, role, runner, host, state)
                        VALUES ('r', '1', $1, false, 'fixer', 'alpha', 'h', 'running')`,
    "a directory": `INSERT INTO resource (kind, locator, host, owner_kind, owner_id, created_at, expires_at, last_used_at, updated_at)
                    VALUES ('workspace', '/w/t', 'h', 'thread', $1, now(), now(), now(), now())`,
  };
  for (const [what, sql] of Object.entries(busy)) {
    it(`keeps one with ${what}`, async () => {
      const key = await known(1, 400);
      await testDb.db.query(sql, [key]);
      assert.equal(await forget(), 0);
      assert.deepEqual(await left("hold"), [key]);
    });
  }

  it("leaves one alone that is being opened again at the same time", async () => {
    const key = await known(1, 400);
    await testDb.db.transaction(async (tx) => {
      await tx.query("UPDATE thread SET closed_at = NULL WHERE thread_key = $1", [key]);
      assert.equal(await forget(), 0);
    });
    assert.equal(await forget(), 0);
    assert.deepEqual(await left("hold"), [key]);
  });
});

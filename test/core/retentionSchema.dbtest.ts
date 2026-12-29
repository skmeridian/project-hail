// The retention rules against the migrated schema: a rule that names a table
// or a column that does not exist would never delete anything.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import type { SqlParam } from "../../src/core/db.js";
import type { Queryable } from "../../src/core/resourcesPg.js";
import { retentionLines } from "../../src/core/janitorReport.js";
import { DEFAULT_RETENTION_DAYS, retentionRules, runRetention } from "../../src/core/retention.js";
import type { RetentionResult } from "../../src/core/retention.js";
import { PgRuntimeConfigStore } from "../../src/core/runtimeConfig.js";
import { openTestDb } from "./support/testDb.js";
import type { TestDb } from "./support/testDb.js";

const DAY_MS = 86_400_000;
const rules = retentionRules(DEFAULT_RETENTION_DAYS);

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

it("every retention rule runs on the migrated schema", async () => {
  assert.ok(rules.length > 0);
  for (const dryRun of [true, false]) {
    assert.deepEqual(
      await runRetention(db, rules, { dryRun }),
      rules.map(({ table }) => ({ table, rows: 0, status: "done" })),
    );
  }
});

it("deletes the audit rows of runtime settings after their time, and not before", async () => {
  const store = new PgRuntimeConfigStore(testDb.db);
  await store.set("worker.max_jobs", 2, "test");
  const pass = async (days: number): Promise<number | undefined> => {
    const now = (): Date => new Date(Date.now() + days * DAY_MS);
    const results = await runRetention(db, rules, { now });
    return results.find(({ table }) => table === "runtime_config_audit")?.rows;
  };
  const keep = DEFAULT_RETENTION_DAYS.audit ?? 0;
  assert.equal(await pass(keep - 1), 0);
  assert.equal((await store.audit()).length, 1);
  assert.equal(await pass(keep + 1), 1);
  assert.equal((await store.audit()).length, 0);
  assert.equal(await store.get("worker.max_jobs"), 2, "the setting itself stays");
});

it("keeps an effect of unknown outcome however old it is, counts it, and deletes a confirmed one", async () => {
  const { db: pg } = testDb;
  const old = "now() - interval '3 years'";
  const key = "octo-org/widgets#41";
  await pg.query(
    `INSERT INTO thread (thread_key, repo, pr, created_at, closed_at)
     VALUES ($1, 'octo-org/widgets', 41, ${old}, ${old})`,
    [key],
  );
  for (const state of ["reserved", "attempted", "confirmed"]) {
    await pg.query(
      `INSERT INTO effect (thread_key, kind, key, state, created_at) VALUES ($1, 'merge', $2, $2, ${old})`,
      [key, state],
    );
  }
  const expected = { table: "effect", rows: 2, status: "done", kept: 1 };
  for (const dryRun of [true, false]) {
    const results = await runRetention(db, rules, { dryRun });
    assert.deepEqual(
      results.find(({ table }) => table === "effect"),
      expected,
    );
    const [line] = retentionLines([expected as RetentionResult], dryRun);
    assert.match(
      line ?? "",
      /2 rows from effect; 1 kept past the limit, because the outcome is not known$/u,
    );
  }
  const { rows } = await pg.query("SELECT state FROM effect WHERE thread_key = $1", [key]);
  assert.deepEqual(rows, [{ state: "attempted" }]);
  for (const table of ["effect", "thread"]) {
    await pg.query(`DELETE FROM ${table} WHERE thread_key = $1`, [key]);
  }
});

describe("what limits and earlier-work checks read about a pull request", () => {
  /** One finished row per table, three years old. `$1` is the thread key and `$2` a text that tells rows apart. */
  const OLD = "now() - interval '3 years'";
  const OLD_ROW: Readonly<Record<string, string>> = {
    effect: `INSERT INTO effect (thread_key, kind, key, state, created_at)
             VALUES ($1, 'merge', $2, 'confirmed', ${OLD})`,
    work_log: `INSERT INTO work_log (thread_key, kind, started_at, ended_at)
               VALUES ($1, $2, ${OLD}, ${OLD})`,
    conflict_try: `INSERT INTO conflict_try (thread_key, shadow, head, base, files, started_at)
                   VALUES ($1, false, $2, 'b', '[{"path": "a.ts"}]', ${OLD})`,
    shadow_decision: `INSERT INTO shadow_decision
                        (thread_key, head_sha, commit_sha, outcome, detail, first_at, decided_at)
                      SELECT $1, sha, sha, 'undecided', '{}', ${OLD}, ${OLD}
                      FROM (SELECT encode(sha256(convert_to($2, 'UTF8')), 'hex') AS sha) AS made`,
    command_consent: `INSERT INTO command_consent (thread_key, shadow, stale, generation, updated_at)
                      VALUES ($1, $2 = '', false, 1, ${OLD})`,
    shadow_patch: `INSERT INTO shadow_patch
                     (thread_key, head_sha, parent_sha, remote_sha, files, file_count, created_at)
                   SELECT $1, sha, sha, sha, '[]', 0, ${OLD}
                   FROM (SELECT encode(sha256(convert_to($2, 'UTF8')), 'hex') AS sha) AS made`,
    job: `INSERT INTO job (kind, dedupe_key, thread_key, state, finished_at)
          VALUES ('run.fixer', $2, $1, 'failed', ${OLD})`,
    usage_ledger: `INSERT INTO usage_ledger (run_id, thread_key, repo, role, runner, state,
                     estimated, started_at, expires_at)
                   VALUES ($2, $1, 'octo-org/widgets', 'fixer', 'alpha', 'settled',
                     false, ${OLD}, ${OLD})`,
    processed_event: `INSERT INTO processed_event (forge_id, repo, object_id, edit_version,
                        first_delivery_id, recorded_at, thread_key)
                      VALUES ('main', 'octo-org/widgets', $2, 'v', 'd', ${OLD}, $1)`,
  };
  const TABLES = Object.keys(OLD_ROW);
  const THREADS: Readonly<Record<string, string | null>> = {
    "octo-org/widgets#1": null,
    "octo-org/widgets#2": "now() - interval '1 day'",
    "octo-org/widgets#3": OLD,
  };

  it("has the rule on every table with a thread key, or says here why age is enough", async () => {
    const withThread = await testDb.db.query(
      `SELECT table_name AS name FROM information_schema.columns
       WHERE table_schema = current_schema() AND column_name = 'thread_key'`,
    );
    const names = new Set(withThread.rows.map((row) => row["name"]));
    const byAge = rules
      .filter((rule) => names.has(rule.table) && rule.pullRequest === undefined)
      .filter((rule) => rule.table !== "thread") // The pull request itself: retentionClosed.dbtest.ts.
      .map((rule) => rule.table);
    // Nothing decides from a run that has ended: usage is counted from `usage_ledger`.
    // A commit of shadow mode holds repository content; its reader takes a missing one for gone.
    // The newest decision of shadow mode has a rule of its own; one of an earlier head goes by age.
    // A preserved patch is only for a person to look at. The audit is a record of its own.
    assert.deepEqual(byAge, [
      "agent_run",
      "shadow_decision",
      "shadow_commit",
      "preserved_work",
      "audit",
    ]);
    const kept = rules.filter((rule) => rule.pullRequest !== undefined).map(({ table }) => table);
    assert.deepEqual([...kept, "shadow_decision"].sort(), [...TABLES].sort());
    const buildResultRule = rules.find((rule) => rule.table === "build_result");
    assert.equal(buildResultRule?.keepDays, DEFAULT_RETENTION_DAYS.preservedWork);
    assert.match(buildResultRule?.where ?? "", /build_item/u);
  });

  it("stays while the pull request is open or lately closed, and goes long after it closed", async () => {
    for (const [key, closedAt] of Object.entries(THREADS)) {
      await testDb.db.query(
        `INSERT INTO thread (thread_key, repo, pr, created_at, closed_at)
         VALUES ($1, 'octo-org/widgets', split_part($1, '#', 2)::int, ${OLD}, ${closedAt ?? "NULL"})`,
        [key],
      );
      for (const table of TABLES) await testDb.db.query(OLD_ROW[table] ?? "", [key, key]);
    }
    // The key an open pull request had before a rename, and one Hail never took up.
    await testDb.db.query(
      "UPDATE thread SET former_keys = '{octo-org/gadgets#1}' WHERE thread_key = 'octo-org/widgets#1'",
    );
    for (const key of ["octo-org/gadgets#1", "octo-org/widgets#99"]) {
      for (const table of TABLES) await testDb.db.query(OLD_ROW[table] ?? "", [key, key]);
    }
    await testDb.db.query(OLD_ROW["processed_event"] ?? "", [null, "written by an older worker"]);

    const dry = await runRetention(db, rules, { dryRun: true });
    const real = await runRetention(db, rules);
    const others = (results: typeof real) => results.filter(({ table }) => table !== "thread");
    assert.deepEqual(others(real), others(dry), "a dry run counts what a real one deletes");

    const open = ["octo-org/gadgets#1", "octo-org/widgets#1", "octo-org/widgets#2"];
    const unknown = "octo-org/widgets#99";
    const left = async (table: string): Promise<unknown[]> => {
      const rows = await testDb.db.query(`SELECT thread_key AS key FROM ${table} ORDER BY 1`);
      return rows.rows.map((row) => row["key"]);
    };
    for (const table of ["effect", "shadow_decision"]) {
      assert.deepEqual(await left(table), [...open, unknown], table);
    }
    // What a limit adds up stays as a sum, for a pull request that is opened again.
    const all = [...open, "octo-org/widgets#3", unknown];
    assert.deepEqual(await left("work_log WHERE kind <> 'sum'"), [...open, unknown]);
    assert.deepEqual(await left("work_log"), all);
    assert.deepEqual(await left("conflict_try WHERE head <> ''"), [...open, unknown]);
    assert.deepEqual(await left("conflict_try"), all);
    assert.deepEqual(await left("job"), open);
    assert.deepEqual(await left("command_consent"), open);
    assert.deepEqual(await left("usage_ledger"), open);
    assert.deepEqual(await left("processed_event"), [...open, null]);
  });
});

it("deletes old patches, usage, commands, audit rows and worker generations, and keeps new and unfinished ones", async () => {
  const { db: pg } = testDb;
  const old = "now() - interval '3 years'";
  for (const [name, at] of [
    ["old", old],
    ["new", "now()"],
  ] as const) {
    await pg.query(
      `INSERT INTO preserved_work (id, thread_key, head_sha, base_sha, run_id, bytes, sha256, patch, created_at)
       VALUES ($1, 'octo-org/widgets#7', 'h', 'b', $1, 1, 's', 'x', ${at})`,
      [name],
    );
    await pg.query(
      `INSERT INTO authz_command_spend (spend_id, actor_key, pr_key, at) VALUES ($1, 'a', 'p', ${at})`,
      [name],
    );
    await pg.query(
      `INSERT INTO breaker_audit (scope, scope_id, action, reason, actor, at)
       VALUES ('repo', $1, 'opened', 'manual', 'operator', ${at})`,
      [name],
    );
    await pg.query(
      `INSERT INTO audit (at, actor, actor_kind, action, outcome)
       VALUES (${at}, $1, 'system', 'hold', 'allowed')`,
      [name],
    );
    await pg.query(
      `INSERT INTO worker_generation (supervisor, host, version, state, started_at, finished_at)
       VALUES ($1, 'h', '1', 'exited', ${at}, ${at}), ($1 || '-runs', 'h', '1', 'live', ${at}, NULL)`,
      [name],
    );
    await pg.query(
      `INSERT INTO worker_reload_request (supervisor, requested_by, requested_at, completed_at, outcome)
       VALUES ($1, 'o', ${at}, ${at}, 'promoted'), ($1 || '-waits', 'o', ${at}, NULL, NULL)`,
      [name],
    );
  }
  const usage = async (id: string, state: string, at: string, expires: string) =>
    pg.query(
      `INSERT INTO usage_ledger (run_id, thread_key, repo, role, runner, state, estimated, started_at, expires_at)
       VALUES ($1, 't', 'octo-org/widgets', 'reviewer', 'alpha', $2, false, ${at}, ${expires})`,
      [id, state],
    );
  await usage("old", "settled", old, old);
  await usage("abandoned", "reserved", old, old);
  await usage("held", "reserved", old, "now() + interval '1 hour'");
  await usage("new", "settled", "now()", "now()");

  const tables = [
    "preserved_work",
    "authz_command_spend",
    "breaker_audit",
    "audit",
    "usage_ledger",
    "worker_generation",
    "worker_reload_request",
  ];
  const counted = async (dryRun: boolean): Promise<unknown[]> => {
    const results = await runRetention(db, rules, { dryRun, batchSize: 1 });
    return tables.map((table) => {
      const found = results.find((result) => result.table === table);
      return [table, found?.rows, found?.status];
    });
  };
  const expected = tables.map((table) => [table, table === "usage_ledger" ? 2 : 1, "done"]);
  assert.deepEqual(await counted(true), expected);
  assert.deepEqual(await counted(false), expected);

  const left = async (sql: string): Promise<unknown[]> =>
    (await pg.query(sql)).rows.map((row) => row["id"]);
  assert.deepEqual(await left("SELECT id FROM preserved_work"), ["new"]);
  assert.deepEqual(await left("SELECT spend_id AS id FROM authz_command_spend"), ["new"]);
  assert.deepEqual(await left("SELECT scope_id AS id FROM breaker_audit"), ["new"]);
  assert.deepEqual(await left("SELECT actor AS id FROM audit"), ["new"]);
  assert.deepEqual(
    await left(
      "SELECT run_id AS id FROM usage_ledger WHERE run_id IN ('old', 'abandoned', 'held', 'new') ORDER BY 1",
    ),
    ["held", "new"],
  );
  assert.deepEqual(await left("SELECT supervisor AS id FROM worker_generation ORDER BY id"), [
    "new",
    "new-runs",
    "old-runs",
  ]);
  assert.deepEqual(await left("SELECT supervisor AS id FROM worker_reload_request ORDER BY id"), [
    "new",
    "new-waits",
    "old-waits",
  ]);
  // Retention lifted the protection for its own statement only.
  await assert.rejects(pg.query("DELETE FROM audit"), /append-only/u);
});

it("a prune in a transaction of the caller leaves the audit protected after it", async () => {
  await testDb.db.query(
    `INSERT INTO audit (at, actor, actor_kind, action, outcome)
     VALUES (now() - interval '3 years', 'tx-old', 'system', 'hold', 'allowed'),
            (now(), 'tx-new', 'system', 'hold', 'allowed')`,
  );
  let deleted: number | undefined;
  const both = testDb.db.transaction(async (tx) => {
    const pruned = await runRetention(
      { query: (text, values) => tx.query(text, values as readonly SqlParam[] | undefined) },
      rules.filter(({ table }) => table === "audit"),
    );
    deleted = pruned[0]?.rows;
    await tx.query("DELETE FROM audit");
  });
  await assert.rejects(both, /append-only/u);
  assert.equal(deleted, 1);
});

// Retention and lease reading against real Postgres. The tables other
// modules own are created here in a private schema, in their contract shape,
// so this test does not depend on their migrations.
import assert from "node:assert/strict";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

import { PgLeaseReader } from "../../src/core/leasesPg.js";
import { PgResourceStore } from "../../src/core/resourcesPg.js";
import { DEFAULT_RETENTION_DAYS, retentionRules, runRetention } from "../../src/core/retention.js";
import type { TestDatabase } from "./resources.support.js";
import { applyMigration, openTestDatabase } from "./resources.support.js";

const NOW = new Date("2031-03-04T12:00:00Z");
const now = (): Date => NOW;
const daysAgo = (days: number): Date => new Date(NOW.getTime() - days * 86_400_000);

let database: TestDatabase;

before(async () => {
  database = await openTestDatabase("retention");
  await applyMigration(database.pool, "100_resource.sql");
  await database.pool.query(`
    CREATE TABLE job (
      id bigserial PRIMARY KEY, kind text NOT NULL, state text NOT NULL, thread_key text NOT NULL DEFAULT 't',
      attempts integer NOT NULL DEFAULT 0, finished_at timestamptz);
    CREATE TABLE thread (
      thread_key text PRIMARY KEY, former_keys text[] NOT NULL DEFAULT '{}', closed_at timestamptz);
    CREATE TABLE delivery (
      delivery_guid text PRIMARY KEY, received_at timestamptz NOT NULL);
    CREATE TABLE agent_run (
      id bigserial PRIMARY KEY, job_id text, state text NOT NULL, finished_at timestamptz);
  `);
});
after(async () => {
  await database.close();
});
beforeEach(async () => {
  await database.pool.query(
    "TRUNCATE job, delivery, agent_run, resource, resource_host RESTART IDENTITY",
  );
});

async function count(table: string): Promise<number> {
  const result = await database.pool.query<{ n: string }>(`SELECT count(*) AS n FROM ${table}`);
  return Number(result.rows[0]?.n);
}

describe("runRetention", () => {
  const rules = retentionRules(DEFAULT_RETENTION_DAYS);

  it("deletes only finished rows past their limit", async () => {
    await database.pool.query(
      `INSERT INTO job (kind, state, finished_at) VALUES
         ('review', 'done', $1), ('review', 'failed', $1), ('review', 'done', $2),
         ('review', 'queued', NULL), ('review', 'claimed', NULL), ('review', 'queued', $1)`,
      [daysAgo(31), daysAgo(29)],
    );
    await database.pool.query(
      "INSERT INTO delivery VALUES ('old', $1), ('edge', $2), ('new', $3)",
      [daysAgo(31), daysAgo(30), daysAgo(1)],
    );
    await database.pool.query(
      "INSERT INTO agent_run (state, finished_at) VALUES ('exited', $1), ('running', NULL)",
      [daysAgo(91)],
    );

    const results = await runRetention(database.pool, rules, { now });

    const by = Object.fromEntries(results.map((result) => [result.table, result]));
    assert.deepEqual([by["job"]?.rows, by["job"]?.status], [2, "done"]);
    assert.deepEqual([by["delivery"]?.rows, by["delivery"]?.status], [1, "done"]);
    assert.deepEqual([by["agent_run"]?.rows, by["agent_run"]?.status], [1, "done"]);
    assert.equal(
      await count("job"),
      4,
      "queued and claimed jobs are never deleted, whatever their age",
    );
    assert.equal(await count("delivery"), 2);
    assert.equal(await count("agent_run"), 1);
  });

  it("reports tables that are not part of this database instead of failing", async () => {
    const results = await runRetention(database.pool, rules, { now });
    const by = Object.fromEntries(results.map((result) => [result.table, result.status]));
    assert.equal(by["effect"], "skipped");
    assert.equal(by["runtime_config_audit"], "skipped");
    assert.equal(by["resource"], "done");
  });

  it("says that a rule failed when its column does not exist, with the code, and goes on", async () => {
    const events: unknown[] = [];
    const log = { event: (_name: string, fields?: object) => void events.push(fields) };
    const rule = { table: "delivery", timeColumn: "changed_at", keepDays: 1 };
    const others = rules.filter(({ table }) => table === "job");
    const [bad, next] = await runRetention(database.pool, [rule, ...others], { now, log });
    assert.deepEqual([bad?.status, bad?.code], ["failed", "42703"]);
    assert.equal(next?.status, "done");
    assert.deepEqual(events[0], {
      ...{ table: "delivery", rows: 0, status: "failed", dryRun: false },
      code: "42703",
    });
  });

  it("works in bounded batches and continues on the next pass", async () => {
    await database.pool.query(
      `INSERT INTO delivery SELECT 'd' || n, $1 FROM generate_series(1, 25) AS n`,
      [daysAgo(40)],
    );
    const rule = rules.filter((item) => item.table === "delivery");

    const first = await runRetention(database.pool, rule, { now, batchSize: 10, maxBatches: 2 });
    assert.deepEqual(first, [{ table: "delivery", rows: 20, status: "more" }]);
    assert.equal(await count("delivery"), 5);

    const second = await runRetention(database.pool, rule, { now, batchSize: 10, maxBatches: 2 });
    assert.deepEqual(second, [{ table: "delivery", rows: 5, status: "done" }]);
  });

  it("a dry run counts and deletes nothing", async () => {
    await database.pool.query("INSERT INTO delivery VALUES ('old', $1), ('new', $2)", [
      daysAgo(31),
      daysAgo(1),
    ]);
    const results = await runRetention(database.pool, rules, { now, dryRun: true });
    assert.equal(results.find((result) => result.table === "delivery")?.rows, 1);
    assert.equal(await count("delivery"), 2);
  });

  it("splits the work between two concurrent passes without deleting twice", async () => {
    await database.pool.query(
      `INSERT INTO delivery SELECT 'd' || n, $1 FROM generate_series(1, 400) AS n`,
      [daysAgo(40)],
    );
    const rule = rules.filter((item) => item.table === "delivery");
    const passes = await Promise.all(
      Array.from({ length: 4 }, () => runRetention(database.pool, rule, { now, batchSize: 50 })),
    );
    const total = passes.flat().reduce((sum, result) => sum + result.rows, 0);
    assert.equal(total + (await count("delivery")), 400);
    await runRetention(database.pool, rule, { now });
    assert.equal(await count("delivery"), 0);
  });

  it("removes released ledger rows by age and never a live one", async () => {
    const clock = { at: daysAgo(40) };
    const store = new PgResourceStore(database.pool, () => clock.at);
    const make = (name: string) =>
      store.register({
        kind: "tempdir",
        locator: path.resolve("/srv/hail/work", name),
        host: "worker-a",
        owner: { kind: "job", id: "1" },
      });
    const oldReleased = await make("a");
    const live = await make("b");
    await store.release(oldReleased.id);
    clock.at = daysAgo(2);
    const recent = await make("c");
    await store.release(recent.id);

    await runRetention(database.pool, rules, { now });

    assert.equal(await store.get(oldReleased.id), null);
    assert.equal((await store.get(live.id))?.state, "active");
    assert.equal((await store.get(recent.id))?.state, "released");
  });
});

describe("PgLeaseReader", () => {
  it("reports a job alive only while claimed, and only for the attempt that registered", async () => {
    await database.pool.query(
      `INSERT INTO job (kind, state, attempts) VALUES
         ('run.fixer', 'claimed', 2), ('run.fixer', 'queued', 1), ('run.fixer', 'done', 1)`,
    );
    await database.pool.query(
      `INSERT INTO agent_run (state, job_id)
       VALUES ('running', '700'), ('exited', '3'), ('starting', '700')`,
    );
    const reader = new PgLeaseReader(database.pool);
    const live = await reader.liveOwners([
      { kind: "job", id: "1", lease: "2" },
      { kind: "job", id: "1", lease: "1" },
      { kind: "job", id: "1" },
      { kind: "job", id: "2", lease: "1" },
      { kind: "job", id: "3" },
      { kind: "job", id: "404" },
      { kind: "job", id: "700" },
      { kind: "job", id: "not-a-number" },
      { kind: "run", id: "1" },
      { kind: "run", id: "2" },
      { kind: "run", id: "3" },
      { kind: "thread", id: "octo-org/widgets#7" },
    ]);
    assert.deepEqual(live, [
      { kind: "job", id: "1", lease: "2" },
      { kind: "job", id: "1" },
      { kind: "job", id: "700" },
      { kind: "run", id: "1" },
      { kind: "run", id: "3" },
    ]);
    assert.deepEqual(await reader.liveOwners([]), []);
  });

  it("throws when it cannot tell, so the janitor treats owners as alive", async () => {
    await database.pool.query("ALTER TABLE job RENAME TO job_hidden");
    try {
      await assert.rejects(new PgLeaseReader(database.pool).liveOwners([{ kind: "job", id: "1" }]));
    } finally {
      await database.pool.query("ALTER TABLE job_hidden RENAME TO job");
    }
  });
});

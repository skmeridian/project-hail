// Proves the snapshot SQL is valid Postgres and that the row mappers accept
// what the driver really returns (bigint and numeric as strings).
//
// The aggregation cases use TEMPORARY tables with only the columns the
// snapshot reads. The last group runs the default queries against the
// migrated schema, so the names here cannot drift from the migrations.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import pg from "pg";

import type { SqlParam } from "../../src/core/db.js";
import { unfenced } from "../../src/core/ownershipFence.js";
import { PgWaitStore } from "../../src/core/waits.js";
import { formatStatus } from "../../src/observability/formatStatus.js";
import { readSnapshot } from "../../src/observability/snapshot.js";
import type { SnapshotQueryRunner } from "../../src/observability/snapshot.js";
import { DEFAULT_SNAPSHOT_TABLES } from "../../src/observability/snapshotQueries.js";
import { openTestDb } from "../core/support/testDb.js";
import type { TestDb } from "../core/support/testDb.js";

const NOW = new Date("2026-01-01T12:00:00.000Z");
const TABLES = {
  job: "obs_snapshot_job",
  wait: "obs_snapshot_wait",
  breaker: "obs_snapshot_breaker",
  resource: "obs_snapshot_resource",
};

describe("snapshot queries against Postgres", () => {
  const client = new pg.Client({ connectionString: process.env["HAIL_TEST_DATABASE_URL"] });
  const runner: SnapshotQueryRunner = {
    query: async (text, values) => (await client.query(text, [...values])).rows as unknown[],
  };

  before(async () => {
    await client.connect();
    await client.query(`
      CREATE TEMPORARY TABLE ${TABLES.job} (
        id bigserial PRIMARY KEY, kind text NOT NULL, state text NOT NULL,
        available_at timestamptz NOT NULL, claimed_at timestamptz, heartbeat_at timestamptz);
      CREATE TEMPORARY TABLE ${TABLES.wait} (thread_key text NOT NULL, head text NOT NULL, reason text NOT NULL);
      CREATE TEMPORARY TABLE ${TABLES.breaker} (
        scope text NOT NULL, scope_id text NOT NULL, reason text NOT NULL, "until" timestamptz);
      CREATE TEMPORARY TABLE ${TABLES.resource} (id bigserial PRIMARY KEY, kind text NOT NULL, state text NOT NULL);
    `);
  });

  after(async () => {
    await client.end();
  });

  it("reads an empty installation as empty, not unreadable", async () => {
    const snapshot = await readSnapshot({ runner, now: () => NOW, tables: TABLES });
    assert.deepEqual(snapshot.unreadable, []);
    assert.deepEqual(snapshot.queue, []);
    assert.equal(snapshot.oldestLeaseAgeSeconds, null);
  });

  it("aggregates queue, lease, waits, breakers and resources", async () => {
    await client.query(
      `INSERT INTO ${TABLES.job} (kind, state, available_at, claimed_at, heartbeat_at) VALUES
        ('run.fixer', 'queued',  $1::timestamptz - interval '10 minutes', NULL, NULL),
        ('run.fixer', 'queued',  $1::timestamptz - interval '2 minutes',  NULL, NULL),
        ('run.fixer', 'queued',  $1::timestamptz + interval '1 hour',     NULL, NULL),
        ('run.fixer', 'claimed', $1::timestamptz - interval '1 hour', $1::timestamptz - interval '5 minutes', $1::timestamptz - interval '30 seconds'),
        ('run.merge', 'claimed', $1::timestamptz - interval '1 hour', $1::timestamptz - interval '90 seconds', NULL),
        ('run.merge', 'queued',  $1::timestamptz + interval '1 hour',     NULL, NULL),
        ('push',      'done',    $1::timestamptz - interval '1 day',      NULL, NULL)`,
      [NOW],
    );
    await client.query(
      `INSERT INTO ${TABLES.wait} (thread_key, head, reason) VALUES
        ('octo-org/widgets#1', 'aaa', 'checks-pending'),
        ('octo-org/widgets#1', 'bbb', 'checks-pending'),
        ('octo-org/widgets#2', 'ccc', 'checks-pending'),
        ('octo-org/widgets#2', 'ccc', 'human-review')`,
    );
    await client.query(
      `INSERT INTO ${TABLES.breaker} (scope, scope_id, reason, "until") VALUES
        ('runner', 'alpha', 'usage-exhausted', $1::timestamptz + interval '1 hour'),
        ('runner', 'beta',  'usage-exhausted', NULL),
        ('runner', 'gamma', 'usage-exhausted', $1::timestamptz - interval '1 minute'),
        ('global', '',      'manual',          NULL)`,
      [NOW],
    );
    await client.query(
      `INSERT INTO ${TABLES.resource} (kind, state) VALUES
        ('workspace', 'active'), ('workspace', 'active'), ('tempdir', 'releasing'), ('tempdir', 'released')`,
    );

    const snapshot = await readSnapshot({ runner, now: () => NOW, tables: TABLES });
    assert.deepEqual(snapshot.unreadable, []);
    assert.deepEqual(snapshot.queue, [
      { kind: "run.fixer", queued: 3, claimed: 1, oldestAgeSeconds: 600 },
      { kind: "run.merge", queued: 1, claimed: 1, oldestAgeSeconds: null },
    ]);
    assert.equal(snapshot.oldestLeaseAgeSeconds, 90);
    assert.deepEqual(snapshot.parked, [
      { reason: "checks-pending", threads: 2 },
      { reason: "human-review", threads: 1 },
    ]);
    assert.deepEqual(snapshot.breakers, [
      { scope: "global", reason: "manual", open: 1 },
      { scope: "runner", reason: "usage-exhausted", open: 2 },
    ]);
    assert.deepEqual(snapshot.resources, [
      { kind: "tempdir", state: "releasing", resources: 1 },
      { kind: "workspace", state: "active", resources: 2 },
    ]);
    assert.match(formatStatus(snapshot), /run\.fixer\s+3\s+1\s+10m 0s/u);
  });

  it("reports a missing table as one unreadable section", async () => {
    const snapshot = await readSnapshot({
      runner,
      now: () => NOW,
      tables: { ...TABLES, breaker: "obs_snapshot_absent" },
    });
    assert.deepEqual(snapshot.unreadable, ["breakers"]);
    assert.equal(snapshot.resources?.length, 2);
  });
});

describe("the default snapshot against the migrated schema", () => {
  let testDb: TestDb;

  before(async () => {
    testDb = await openTestDb();
  });
  after(async () => {
    await testDb.close();
  });

  it("names only tables that a migration creates", async () => {
    for (const [section, table] of Object.entries(DEFAULT_SNAPSHOT_TABLES)) {
      const found = await testDb.db.query(
        "SELECT 1 FROM information_schema.tables WHERE table_schema = $1 AND table_name = $2",
        [testDb.schema, table],
      );
      assert.equal(found.rowCount, 1, `${section}: no migration creates the table ${table}`);
    }
  });

  it("reads every section, and sees a parked thread", async () => {
    const waits = new PgWaitStore(testDb.db, { fence: unfenced("snapshot test without an owner") });
    await waits.wait("octo-org/widgets#1", "aaa", "checks-pending", ["checks"], undefined, {
      onExpiry: "notice",
    });
    const snapshot = await readSnapshot({
      runner: {
        query: async (text, values) =>
          (await testDb.db.query(text, values as readonly SqlParam[])).rows,
      },
      now: () => new Date(),
    });
    assert.deepEqual(snapshot.unreadable, []);
    assert.deepEqual(snapshot.parked, [{ reason: "checks-pending", threads: 1 }]);
  });
});

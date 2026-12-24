// Integration tests for the audit trail and the rate-limit counters against a
// real Postgres: the append-only trigger and the atomic counter upsert cannot
// be proven with a fake. Run with `pnpm test:db`.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import pg from "pg";

import { PgAuditStore, PgCounterStore } from "../../src/authz/pgStores.js";
import type { Queryable } from "../../src/authz/pgStores.js";

const SCHEMA = `hail_authz_test_${String(process.pid)}`;
const MIGRATION = join("migrations", "130_audit.sql");

describe("authz Postgres stores", () => {
  let pool: pg.Pool;
  let db: Queryable;

  before(async () => {
    const connectionString = process.env["HAIL_TEST_DATABASE_URL"];
    assert.ok(connectionString, "HAIL_TEST_DATABASE_URL must be set");
    // A private schema, so this file never touches another suite's tables.
    pool = new pg.Pool({ connectionString, max: 8, options: `-c search_path=${SCHEMA}` });
    await pool.query(`CREATE SCHEMA ${SCHEMA}`);
    const sql = await readFile(MIGRATION, "utf8");
    await pool.query(sql);
    await pool.query(sql); // re-runnable
    db = { query: (text, values) => pool.query(text, [...values]) };
  });

  after(async () => {
    await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await pool.end();
  });

  it("appends and lists audit rows, newest first, with filters", async () => {
    const audit = new PgAuditStore(db);
    await audit.append({
      actor: "mallory",
      actorKind: "forge",
      role: "none",
      action: "command.fix",
      outcome: "denied",
      reason: "role-too-low",
      repo: { forgeId: "main", slug: "octo-org/widgets" },
      pr: 7,
      threadKey: "octo-org/widgets#7",
    });
    await audit.append({
      actor: "dana",
      actorKind: "operator",
      role: "operator",
      action: "runtime-config.set",
      outcome: "changed",
      oldValue: { dryRun: false },
      newValue: { dryRun: true },
      detail: ["note", 1, null],
    });

    const all = await audit.list();
    assert.deepEqual(
      all.map((row) => row.actor),
      ["dana", "mallory"],
    );
    assert.deepEqual(all[0]?.oldValue, { dryRun: false });
    assert.deepEqual(all[0]?.newValue, { dryRun: true });
    assert.deepEqual(all[0]?.detail, ["note", 1, null]);
    assert.equal(all[0]?.repo, null);
    assert.ok(all[0]?.at instanceof Date);

    const denied = await audit.list({ outcome: "denied" });
    assert.equal(denied.length, 1);
    assert.deepEqual(denied[0]?.repo, { forgeId: "main", slug: "octo-org/widgets" });
    assert.equal(denied[0]?.pr, 7);
    assert.equal(denied[0]?.reason, "role-too-low");
    assert.equal((await audit.list({ threadKey: "octo-org/widgets#7" })).length, 1);
    assert.equal((await audit.list({ actor: "dana", limit: 1 })).length, 1);
    assert.equal((await audit.list({ actor: "nobody" })).length, 0);
  });

  it("refuses UPDATE, DELETE and TRUNCATE on the audit table", async () => {
    await assert.rejects(pool.query("UPDATE audit SET actor = 'someone-else'"), /append-only/u);
    await assert.rejects(pool.query("DELETE FROM audit"), /append-only/u);
    await assert.rejects(pool.query("TRUNCATE audit"), /append-only/u);
    await assert.rejects(
      pool.query(
        "INSERT INTO audit (actor, actor_kind, action, outcome) VALUES ('a','forge','x','maybe')",
      ),
    );
    const count = await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM audit");
    assert.equal(count.rows[0]?.n, 2);
  });

  it("prunes old rows only, in bounded batches, and leaves the table protected", async () => {
    // One session throughout, to show the prune's permission ends with its statement.
    const client = await pool.connect();
    try {
      const audit = new PgAuditStore({ query: (text, values) => client.query(text, [...values]) });
      const future = new Date(Date.now() + 3_600_000);
      assert.equal(await audit.prune(new Date(Date.now() - 3_600_000), 100), 0);
      assert.equal(await audit.prune(future, 1), 1);
      assert.deepEqual(
        (await audit.list()).map((row) => row.actor),
        ["dana"],
      );
      await assert.rejects(client.query("DELETE FROM audit"), /append-only/u);
      assert.equal(await audit.prune(future, 100), 1);
      assert.equal((await audit.list()).length, 0);
    } finally {
      client.release();
    }
  });

  it("counts atomically under concurrent increments", async () => {
    const counters = new PgCounterStore(db);
    const start = new Date("2026-01-01T00:00:00.000Z");
    const end = new Date("2026-01-01T01:00:00.000Z");
    const counts = await Promise.all(
      Array.from({ length: 40 }, () => counters.increment("actor:main:alice", start, end)),
    );
    assert.deepEqual(
      [...counts].sort((a, b) => a - b),
      Array.from({ length: 40 }, (_, i) => i + 1),
    );
    // Another key and another window count separately.
    assert.equal(await counters.increment("actor:main:bob", start, end), 1);
    assert.equal(await counters.increment("actor:main:alice", end, new Date(end.getTime() + 1)), 1);
  });

  it("prunes expired counters only", async () => {
    const counters = new PgCounterStore(db);
    assert.equal(await counters.prune(new Date("2026-01-01T00:30:00.000Z"), 100), 0);
    assert.equal(await counters.prune(new Date("2026-01-01T01:00:00.500Z"), 1), 1);
    assert.equal(await counters.prune(new Date("2026-01-01T02:00:00.000Z"), 100), 2);
    const left = await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM authz_counter");
    assert.equal(left.rows[0]?.n, 0);
  });
});

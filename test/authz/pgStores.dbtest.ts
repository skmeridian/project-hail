// Integration tests for the audit trail and the rate-limit counters against a
// real Postgres: the append-only trigger and the atomic counter upsert cannot
// be proven with a fake. Run with `pnpm test:db`.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import pg from "pg";

import { PgAuditStore, PgCommandSpendStore } from "../../src/authz/pgStores.js";
import type { TransactionalDb } from "../../src/authz/pgStores.js";

const SCHEMA = `hail_authz_test_${String(process.pid)}`;
const MIGRATIONS = ["130_audit.sql", "131_authz_account_ids.sql"].map((name) =>
  join("migrations", name),
);

describe("authz Postgres stores", () => {
  let pool: pg.Pool;
  let db: TransactionalDb;

  before(async () => {
    const connectionString = process.env["HAIL_TEST_DATABASE_URL"];
    assert.ok(connectionString, "HAIL_TEST_DATABASE_URL must be set");
    // A private schema, so this file never touches another suite's tables.
    pool = new pg.Pool({ connectionString, max: 8, options: `-c search_path=${SCHEMA}` });
    await pool.query(`CREATE SCHEMA ${SCHEMA}`);
    // Twice over: every migration is re-runnable.
    for (const file of [...MIGRATIONS, ...MIGRATIONS]) {
      await pool.query(await readFile(file, "utf8"));
    }
    const dropped = await pool.query<{ t: string | null }>(
      "SELECT to_regclass('authz_counter')::text AS t",
    );
    assert.equal(dropped.rows[0]?.t, null);
    db = {
      query: (text, values) => pool.query(text, [...values]),
      transaction: async (fn) => {
        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          const result = await fn({ query: (text, values) => client.query(text, [...values]) });
          await client.query("COMMIT");
          return result;
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        } finally {
          client.release();
        }
      },
    };
  });

  after(async () => {
    await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await pool.end();
  });

  it("appends and lists audit rows, newest first, with filters", async () => {
    const audit = new PgAuditStore(db);
    await audit.append({
      actor: "mallory",
      actorId: "u-666",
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
    assert.equal(denied[0]?.actorId, "u-666");
    assert.equal(all[0]?.actorId, null);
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

  const LIMITS = {
    perActor: { max: 5, windowMs: 3_600_000 },
    perPr: { max: 8, windowMs: 3_600_000 },
  };
  const at = new Date("2026-01-01T00:30:00.000Z");
  const spendOf = (comment: string, actor = "main\nu-101", pr = "main\nocto-org/widgets#7") => ({
    spendId: `${pr}\n${comment}\ncommand.fix`,
    actorKey: actor,
    prKey: pr,
    at,
    limits: LIMITS,
  });

  it("never overshoots a limit under concurrent spends", async () => {
    const spends = new PgCommandSpendStore(db);
    // 20 different comments by one account at once: exactly 5 may pass.
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) => spends.spend(spendOf(`c-${String(i)}`))),
    );
    assert.equal(results.filter((r) => r.allowed).length, 5);
    assert.ok(results.every((r) => r.allowed || r.scope === "actor"));

    // 20 different accounts on one pull request at once: the PR has 3 slots left.
    const others = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        spends.spend(spendOf(`d-${String(i)}`, `main\nu-2${String(i).padStart(2, "0")}`)),
      ),
    );
    assert.equal(others.filter((r) => r.allowed).length, 3);
    const rows = await pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM authz_command_spend",
    );
    assert.equal(rows.rows[0]?.n, 8);
  });

  it("does not spend twice for the same comment, even concurrently", async () => {
    const spends = new PgCommandSpendStore(db);
    const pr = "main\nocto-org/widgets#9";
    const results = await Promise.all(
      Array.from({ length: 12 }, () => spends.spend(spendOf("same", "main\nu-300", pr))),
    );
    assert.ok(results.every((r) => r.allowed));
    assert.equal(results.filter((r) => r.allowed && !r.replay).length, 1);
    const rows = await pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM authz_command_spend WHERE pr_key = $1",
      [pr],
    );
    assert.equal(rows.rows[0]?.n, 1);
  });

  it("charges nothing for a refused spend and slides the window", async () => {
    const spends = new PgCommandSpendStore(db);
    // Pull request #7 is full; a refused account keeps all its own slots.
    const refused = await spends.spend(spendOf("e-1", "main\nu-400"));
    assert.deepEqual(refused, {
      allowed: false,
      reason: "rate-limited",
      scope: "pr",
      retryAt: new Date("2026-01-01T01:30:00.000Z"),
    });
    const mine = await pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM authz_command_spend WHERE actor_key = $1",
      ["main\nu-400"],
    );
    assert.equal(mine.rows[0]?.n, 0);
    // Just inside one window later it is still full; just past it, a slot is free.
    const later = (ms: number) => ({
      ...spendOf(`f-${String(ms)}`, "main\nu-400"),
      at: new Date(at.getTime() + ms),
    });
    assert.equal((await spends.spend(later(3_600_000 - 1))).allowed, false);
    assert.deepEqual(await spends.spend(later(3_600_000)), { allowed: true, replay: false });
  });

  it("prunes old spend records only", async () => {
    const spends = new PgCommandSpendStore(db);
    assert.equal(await spends.prune(at, 100), 0);
    assert.equal(await spends.prune(new Date(at.getTime() + 1), 2), 2);
    assert.equal(await spends.prune(new Date(at.getTime() + 1), 100), 7);
    const left = await pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM authz_command_spend",
    );
    assert.equal(left.rows[0]?.n, 1);
  });
});

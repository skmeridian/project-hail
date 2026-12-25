// Integration tests: the Postgres ownership store must pass the same contract
// suite as the in-memory fake, and two instances racing for a repository over
// separate connections must never both hold it. Run with `pnpm test:db`
// (needs HAIL_TEST_DATABASE_URL).
//
// The tests work in their own schema, created from the migration file and
// dropped afterwards, so they leave nothing behind.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import pg from "pg";

import { mayActOn, readOwnership } from "../../src/core/ownership.js";
import { createRepoOwnershipStore } from "../../src/core/ownershipPg.js";
import type { RepoOwnershipStore } from "../../src/core/types.js";
import type { Queryable } from "../../src/core/usageStore.js";
import { repoOwnershipContract } from "./repoOwnership.contract.js";

const schema = `hail_ownership_test_${randomBytes(6).toString("hex")}`;
const REPO = "https://forge.example#id:101";

let pool: pg.Pool | undefined;

/** A store over the shared pool: each statement may run on a different connection, as two hosts would. */
function db(): Queryable {
  return {
    async query(text, values) {
      assert.ok(pool, "pool is created in before()");
      const result = await pool.query(text, values === undefined ? [] : [...values]);
      return { rows: result.rows as Record<string, unknown>[], rowCount: result.rowCount };
    },
  };
}

async function empty(): Promise<RepoOwnershipStore> {
  await db().query("TRUNCATE repo_ownership");
  return createRepoOwnershipStore(db());
}

before(async () => {
  const connectionString = process.env["HAIL_TEST_DATABASE_URL"];
  assert.ok(connectionString, "HAIL_TEST_DATABASE_URL must be set (scripts/test-db.mjs checks)");
  const admin = new pg.Client({ connectionString });
  await admin.connect();
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
  } finally {
    await admin.end();
  }
  pool = new pg.Pool({ connectionString, max: 8, options: `-c search_path=${schema}` });
  const migration = await readFile(join("migrations", "113_repo_ownership.sql"), "utf8");
  await db().query(migration);
  // Applying it twice must be harmless.
  await db().query(migration);
});

after(async () => {
  if (pool === undefined) return;
  await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await pool.end();
});

repoOwnershipContract("postgres", async () => ({
  store: await empty(),
  advance: (ms) => sleep(ms).then(() => undefined),
}));

describe("postgres ownership store: two instances racing", () => {
  it("never lets both hold a free repository, round after round", async () => {
    const store = await empty();
    for (let round = 0; round < 25; round += 1) {
      const [a, b] = await Promise.all([
        store.claim(REPO, "hail-a", 60_000),
        store.claim(REPO, "hail-b", 60_000),
      ]);
      assert.equal(Number(a.held) + Number(b.held), 1, `round ${String(round)}`);
      const winner = a.held ? "hail-a" : "hail-b";
      const loser = a.held ? "hail-b" : "hail-a";
      assert.equal((await store.owner(REPO))?.instanceId, winner);
      assert.equal(await store.release(REPO, loser), false);
      assert.equal(await store.release(REPO, winner), true);
    }
  });

  it("gives an expired lease to exactly one of the instances racing to take it over", async () => {
    const store = await empty();
    assert.ok((await store.claim(REPO, "hail-old", 100)).held);
    await sleep(160);
    const claims = await Promise.all(
      ["hail-a", "hail-b", "hail-c"].map((id) => store.claim(REPO, id, 60_000)),
    );
    assert.equal(claims.filter((claim) => claim.held).length, 1);
    assert.equal(await store.renew(REPO, "hail-old", 60_000), false);
    assert.notEqual((await store.owner(REPO))?.instanceId, "hail-old");
  });

  it("keeps a renewing holder ahead of a challenger that never stops trying", async () => {
    const store = await empty();
    assert.ok((await store.claim(REPO, "hail-a", 60_000)).held);
    const attempts = await Promise.all(
      Array.from({ length: 40 }, (_, i) =>
        i % 2 === 0 ? store.renew(REPO, "hail-a", 60_000) : store.claim(REPO, "hail-b", 60_000),
      ),
    );
    attempts.forEach((result, i) => {
      if (typeof result === "boolean") assert.equal(result, true, `renew ${String(i)}`);
      else assert.equal(result.held, false, `claim ${String(i)}`);
    });
  });

  it("answers the decision from a real read: the holder may act, the other may not", async () => {
    const store = await empty();
    await store.claim(REPO, "hail-a", 60_000);
    const reading = await readOwnership(store, REPO);
    const repo = { mode: "live", owned: true } as const;
    assert.equal(mayActOn(REPO, reading, { instanceId: "hail-a", repo }).allowed, true);
    assert.deepEqual(mayActOn(REPO, reading, { instanceId: "hail-b", repo }), {
      allowed: false,
      reason: "owned-by-another-instance",
    });
  });

  it("reports an unreachable database as unreadable, not as free", async () => {
    const broken: Pick<RepoOwnershipStore, "owner"> = createRepoOwnershipStore({
      query: () => Promise.reject(new Error("connection refused")),
    });
    assert.deepEqual(await readOwnership(broken, REPO), { readable: false });
  });
});

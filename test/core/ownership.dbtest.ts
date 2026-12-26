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

import { connectDb } from "../../src/core/db.js";
import type { Db } from "../../src/core/db.js";
import { fencedTransaction, OwnershipLostError } from "../../src/core/ownershipFence.js";
import { mayActOn, readOwnership } from "../../src/core/ownership.js";
import { createRepoOwnershipStore } from "../../src/core/ownershipPg.js";
import type { OwnershipFence, RepoOwnershipStore } from "../../src/core/types.js";
import type { Queryable } from "../../src/core/usageStore.js";
import { repoOwnershipContract } from "./repoOwnership.contract.js";

const schema = `hail_ownership_test_${randomBytes(6).toString("hex")}`;
const REPO = "https://forge.example#id:101";

let pool: pg.Pool | undefined;
/** The database as Hail's stores see it: real transactions, one connection each. */
let hail: Db | undefined;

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
  return createRepoOwnershipStore(db(), "process-1");
}

/** Makes every lease `ms` older in the database, so that a test never waits for one to run out. */
async function age(ms: number): Promise<void> {
  await db().query(
    `UPDATE repo_ownership
        SET claimed_at = claimed_at - $1::double precision * interval '1 millisecond',
            expires_at = expires_at - $1::double precision * interval '1 millisecond',
            holders = (SELECT jsonb_object_agg(key, jsonb_set(value, '{until}', to_jsonb(
              (value ->> 'until')::timestamptz - $1::double precision * interval '1 millisecond')))
              FROM jsonb_each(holders))`,
    [ms],
  );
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
  hail = connectDb({ connectionString, schema, maxConnections: 16 });
  const files = ["113_repo_ownership.sql", "114_repo_ownership_epoch.sql"];
  for (const file of [...files, "183_ownership_holders.sql"]) {
    const migration = await readFile(join("migrations", file), "utf8");
    await db().query(migration);
    // Applying it twice must be harmless.
    await db().query(migration);
  }
  await db().query(
    "CREATE TABLE fenced_write (writer text NOT NULL, epoch bigint NOT NULL, seen bigint)",
  );
});

after(async () => {
  await hail?.close();
  if (pool === undefined) return;
  await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await pool.end();
});

repoOwnershipContract("postgres", async () => ({
  store: await empty(),
  sibling: createRepoOwnershipStore(db(), "process-2"),
  advance: age,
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

  it("ends the lease with the last of several processes that leave at the same moment", async () => {
    await empty();
    const stores = ["1", "2", "3", "4"].map((n) => createRepoOwnershipStore(db(), n));
    for (let round = 0; round < 25; round += 1) {
      await Promise.all(stores.map((store) => store.claim(REPO, "hail-a", 60_000)));
      const [stays, ...leave] = stores;
      assert.ok(stays);
      await Promise.all(leave.map((store) => store.release(REPO, "hail-a")));
      assert.equal((await stays.owner(REPO))?.epoch, round + 1);
      await Promise.all(leave.map((store) => store.claim(REPO, "hail-a", 60_000)));
      await Promise.all(stores.map((store) => store.release(REPO, "hail-a")));
      assert.equal(await stays.owner(REPO), null, `round ${String(round)}`);
    }
  });

  it("gives an expired lease to exactly one of the instances racing to take it over", async () => {
    const store = await empty();
    assert.ok((await store.claim(REPO, "hail-old", 60_000)).held);
    await age(60_000);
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
    const broken: Pick<RepoOwnershipStore, "owner"> = createRepoOwnershipStore(
      { query: () => Promise.reject(new Error("connection refused")) },
      "process-1",
    );
    assert.deepEqual(await readOwnership(broken, REPO), { readable: false });
  });
});

describe("ownership fence: Hail's own writes", () => {
  const LONG = 60_000;

  async function fresh(): Promise<{ store: RepoOwnershipStore; hail: Db }> {
    assert.ok(hail, "hail is connected in before()");
    await db().query("TRUNCATE fenced_write");
    return { store: await empty(), hail };
  }

  async function take(store: RepoOwnershipStore, id: string, ttl: number): Promise<OwnershipFence> {
    const claim = await store.claim(REPO, id, ttl);
    assert.ok(claim.held, `${id} takes the lease`);
    return claim.ownership;
  }

  /** One of Hail's own writes: it stores the epoch it ran under and the epoch in force. */
  function write(on: Db, fence: OwnershipFence, before: () => Promise<unknown>): Promise<void> {
    return fencedTransaction(on, fence, async (tx) => {
      await before();
      await tx.query(
        `INSERT INTO fenced_write (writer, epoch, seen)
         VALUES ($1, $2::bigint, (SELECT epoch FROM repo_ownership WHERE repo_id = $3))`,
        [fence.instanceId, fence.epoch, fence.repoId],
      );
    });
  }
  const now = (): Promise<void> => Promise.resolve();
  /** Whether a claim (or a statement with `text`) on this file's table waits for another transaction's lock. */
  async function claimIsBlocked(text = "INSERT INTO repo_ownership"): Promise<boolean> {
    const waiting = await db().query(
      `SELECT 1 FROM pg_locks l JOIN pg_stat_activity a USING (pid)
        WHERE l.relation = 'repo_ownership'::regclass AND a.query LIKE '%' || $1 || '%'
          AND cardinality(pg_blocking_pids(l.pid)) > 0`,
      [text],
    );
    return waiting.rows.length > 0;
  }
  const written = async (): Promise<unknown[]> =>
    (await db().query("SELECT writer FROM fenced_write")).rows.map((row) => row["writer"]);

  it("commits the holder's write and refuses a stale holder's after a takeover", async () => {
    const { store, hail: on } = await fresh();
    const old = await take(store, "hail-a", LONG);
    await write(on, old, now);
    await age(LONG);
    await assert.rejects(write(on, old, now), OwnershipLostError, "expired, not yet taken over");
    const next = await take(store, "hail-b", LONG);
    await assert.rejects(write(on, old, now), OwnershipLostError);
    await write(on, next, now);
    assert.deepEqual(await written(), ["hail-a", "hail-b"]);
  });

  it("refuses an earlier epoch of the same instance, a made-up epoch and an unknown repository", async () => {
    const { store, hail: on } = await fresh();
    const old = await take(store, "hail-a", LONG);
    await store.release(REPO, "hail-a");
    await assert.rejects(write(on, old, now), OwnershipLostError, "released");
    const again = await take(store, "hail-a", LONG);
    await assert.rejects(write(on, old, now), OwnershipLostError, "an older epoch");
    for (const epoch of [null, undefined, 0, Number.NaN, again.epoch + 1]) {
      const vague = { ...again, epoch } as OwnershipFence;
      await assert.rejects(write(on, vague, now), OwnershipLostError, String(epoch));
    }
    const elsewhere = { ...again, repoId: "https://forge.example#id:999" };
    await assert.rejects(write(on, elsewhere, now), OwnershipLostError);
    assert.deepEqual(await written(), []);
    await assert.rejects(db().query("UPDATE repo_ownership SET epoch = NULL"), /not-null/u);
  });

  it("refuses what a paused process decided, although another process kept the lease", async () => {
    const { store, hail: on } = await fresh();
    const sibling = createRepoOwnershipStore(db(), "process-2");
    const paused = await take(store, "hail-a", LONG);
    await age(LONG / 2);
    const working = await take(sibling, "hail-a", LONG);
    await age(LONG / 2);
    await assert.rejects(write(on, paused, now), OwnershipLostError, "its share ran out");
    const again = await take(store, "hail-a", LONG);
    assert.equal(again.epoch, paused.epoch);
    await assert.rejects(write(on, paused, now), OwnershipLostError, "and a new one is no excuse");
    await assert.rejects(write(on, { ...again, share: null }, now), OwnershipLostError);
    await store.release(REPO, "hail-a");
    await assert.rejects(write(on, again, now), OwnershipLostError, "it left");
    await write(on, working, now);
  });

  for (const first of ["release", "claim"] as const) {
    it(`leaves a new process its lease when the last one leaves meanwhile (${first} first)`, async () => {
      const { store: last, hail: on } = await fresh();
      const next = createRepoOwnershipStore(db(), "process-2");
      const old = await take(last, "hail-a", LONG);
      const steps = {
        release: { run: () => last.release(REPO, "hail-a"), text: "SET holders = holders -" },
        claim: { run: () => next.claim(REPO, "hail-a", LONG), text: "INSERT INTO repo_ownership" },
      };
      // Both wait for the row, in this order, so neither sees what the other did before it starts.
      const order = [steps[first], steps[first === "release" ? "claim" : "release"]];
      const waiting: Promise<unknown>[] = [];
      await on.transaction(async (tx) => {
        await tx.query("SELECT 1 FROM repo_ownership FOR UPDATE");
        for (const { run, text } of order) {
          waiting.push(run());
          while (!(await claimIsBlocked(text))) await sleep(20);
        }
      });
      await Promise.all(waiting);
      const held = await next.owner(REPO);
      assert.ok(held?.share, "the new process holds the lease");
      assert.equal((await next.claim(REPO, "hail-b", LONG)).held, false);
      await write(on, held, now);
      await assert.rejects(write(on, old, now), OwnershipLostError, "the one that left");
    });
  }

  it("makes a takeover wait for a write that is already past the fence", async () => {
    const { store, hail: on } = await fresh();
    // The open write locks the row, so this lease has to run out by itself. The
    // write must pass the fence within it; everything after that waits for a fact.
    const old = await take(store, "hail-a", 3_000);
    const order: string[] = [];
    let entered = (): void => undefined;
    let leave = (): void => undefined;
    const inside = new Promise<void>((resolve) => (entered = resolve));
    const released = new Promise<void>((resolve) => (leave = resolve));
    const slow = write(on, old, async () => {
      entered();
      await released;
      order.push("write");
    });
    await Promise.race([inside, slow]);
    while ((await store.owner(REPO)) !== null) await sleep(50);
    // The lease has expired, but the transaction holding the fence is still open.
    const claiming = store.claim(REPO, "hail-b", LONG).then((claim) => {
      order.push("takeover");
      return claim;
    });
    while (order.length === 0 && !(await claimIsBlocked())) await sleep(20);
    leave();
    const next = await claiming;
    await slow;
    assert.ok(next.held && next.ownership.epoch === old.epoch + 1);
    assert.deepEqual(order, ["write", "takeover"]);
    await assert.rejects(write(on, old, now), OwnershipLostError);
  });

  it("never commits a stale holder's write while two instances race over the repository", async () => {
    const { store, hail: on } = await fresh();
    for (let round = 0; round < 5; round += 1) {
      const old = await take(store, `hail-old-${String(round)}`, LONG);
      await write(on, old, now);
      // From here the lease runs out by itself, in the middle of the writes below.
      await db().query(
        "UPDATE repo_ownership SET expires_at = clock_timestamp() + interval '300 milliseconds'",
      );
      let taken = false;
      let refused = 0;
      const writer = async (): Promise<void> => {
        // Keeps writing under its old epoch well past the takeover, as a stalled worker would.
        for (let after = 0; after < 3;) {
          // Only a write that starts after the takeover is certain to be refused.
          if (taken) after += 1;
          await write(on, old, () => sleep(2)).catch((error: unknown) => {
            assert.ok(error instanceof OwnershipLostError);
            refused += 1;
          });
        }
      };
      const challenger = async (): Promise<OwnershipFence> => {
        for (;;) {
          const claim = await store.claim(REPO, `hail-new-${String(round)}`, LONG);
          if (claim.held) {
            taken = true;
            return claim.ownership;
          }
          await sleep(5);
        }
      };
      const [next] = await Promise.all([challenger(), writer(), writer(), writer(), writer()]);
      assert.equal(next.epoch, old.epoch + 1);
      assert.ok(refused >= 12, "every write after the takeover was refused");
      await store.release(REPO, next.instanceId);
    }
    const all = await db().query("SELECT count(*)::int AS n FROM fenced_write");
    assert.ok(Number(all.rows[0]?.["n"]) > 0, "the holder's writes went through");
    const stale = await db().query("SELECT * FROM fenced_write WHERE epoch IS DISTINCT FROM seen");
    assert.deepEqual(stale.rows, [], "each write committed under the epoch in force");
  });
});

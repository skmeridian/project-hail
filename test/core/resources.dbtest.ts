// The resource ledger against real Postgres: the same behavioural suite as the
// fake, plus what only a real database can prove.
import assert from "node:assert/strict";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import { countLeftCheckouts } from "../../src/core/leftCheckouts.js";
import { PgResourceStore } from "../../src/core/resourcesPg.js";
import { CHECKOUT_OF } from "../../src/core/types.js";
import { resourceStoreSuite } from "./resources.suite.js";
import type { TestDatabase } from "./resources.support.js";
import { applyMigration, openTestDatabase } from "./resources.support.js";

let database: TestDatabase;

before(async () => {
  database = await openTestDatabase("resource");
  await applyMigration(database.pool, "100_resource.sql");
});
after(async () => {
  await database.close();
});

resourceStoreSuite("Postgres", (clock) =>
  Promise.resolve({
    store: new PgResourceStore(database.pool, clock.now),
    dispose: async () => {
      await database.pool.query("TRUNCATE resource, resource_host RESTART IDENTITY");
    },
  }),
);

it("notes when a host was last seen on the database's clock, whatever the host's own says", async () => {
  const yesterday = new Date(Date.now() - 86_400_000);
  const store = new PgResourceStore(database.pool, () => yesterday);
  await store.heartbeatHost("worker-a");
  await store.setDiskBlocked("worker-b", "min-free-disk");
  const { rows } = await database.pool.query(
    "SELECT host, last_seen_at > now() - interval '1 hour' AS now FROM resource_host ORDER BY host",
  );
  assert.deepEqual(rows, [
    { host: "worker-a", now: true },
    { host: "worker-b", now: true },
  ]);
  await database.pool.query("TRUNCATE resource, resource_host RESTART IDENTITY");
});

describe("resource migration", () => {
  it("can be applied again without error or data loss", async () => {
    const store = new PgResourceStore(database.pool);
    const row = await store.register({
      kind: "tempdir",
      locator: path.resolve("/srv/hail/work/keep-me"),
      host: "worker-a",
      owner: { kind: "job", id: "1" },
    });
    await applyMigration(database.pool, "100_resource.sql");
    assert.equal((await store.get(row.id))?.state, "active");
    await database.pool.query("TRUNCATE resource, resource_host RESTART IDENTITY");
  });

  it("enforces the ledger's rules in the schema itself", async () => {
    const insert = (columns: string, values: string) =>
      database.pool.query(
        `INSERT INTO resource (kind, locator, host, owner_kind, owner_id,
                               created_at, expires_at, last_used_at, updated_at${columns})
         VALUES ('tempdir', '/x', 'h', 'job', '1', now(), now(), now(), now()${values})`,
      );
    await assert.rejects(insert(", state", ", 'released'"), /resource_released_stamp/u);
    await assert.rejects(insert(", holder_kind", ", 'job'"), /resource_holder_complete/u);
    await assert.rejects(insert(", holder_kind, holder_id", ", 'thread', 'x'"), /holder_kind/u);
    await assert.rejects(insert(", size_bytes", ", -1"), /size_bytes/u);
    await assert.rejects(
      database.pool.query(
        `INSERT INTO resource (kind, locator, host, owner_kind, owner_id,
                               created_at, last_used_at, updated_at)
         VALUES ('tempdir', '/x', 'h', 'job', '1', now(), now(), now())`,
      ),
      /expires_at/u,
      "a row without an expiry must be impossible",
    );
  });

  it("counts the checkouts of one pull request that stayed on one machine", async () => {
    const store = new PgResourceStore(database.pool);
    const later = new Date(Date.now() + 3_600_000);
    const count = (host = "worker-a") =>
      countLeftCheckouts(database.pool, { host, threadKey: "octo-org/widgets#7" });
    let n = 0;
    const checkout = async (threadKey = "octo-org/widgets#7", host = "worker-a") => {
      n += 1;
      const at = { kind: "workspace" as const, host, owner: { kind: "job" as const, id: "1" } };
      const locator = (half: string) => path.resolve(`/srv/hail/${half}/ws-${String(n)}`);
      const half = await store.register({ ...at, locator: locator("host"), expiresAt: later });
      const more = { dependsOn: half.id, meta: { [CHECKOUT_OF]: threadKey }, expiresAt: later };
      return store.register({ ...at, locator: locator("work"), ...more });
    };
    const givenUp = await checkout();
    const withProcess = await checkout();
    const failed = await checkout();
    await checkout();
    // Kept for the next job, which did not come before its time ran out.
    const idle = await checkout();
    await database.pool.query(
      `UPDATE resource SET last_used_at = now() - interval '2 days',
                           expires_at = now() - interval '1 day' WHERE id = $1`,
      [idle.id],
    );
    assert.equal(await count(), 0, "checkouts in use, and an idle one");

    await store.extend(givenUp.id, new Date(0));
    assert.equal(await count(), 1);
    const process = await store.registerIntent({
      ...{ kind: "process", host: "worker-a", owner: { kind: "run", id: "run-1" } },
      ...{ marker: "m-1", dependsOn: withProcess.id },
    });
    assert.equal(await count(), 2);
    await store.beginRelease(failed.id, { staleAfterMs: 0 });
    await store.failRelease(failed.id, "EBUSY");
    assert.equal(await count(), 3);
    for (const [key, host] of [["octo-org/widgets#8"], [undefined, "worker-b"]] as const) {
      await store.extend((await checkout(key, host)).id, new Date(0));
    }
    assert.equal(await count(), 3, "another pull request and another machine do not count");

    await store.release(process.id);
    await store.release(givenUp.id);
    await store.release(failed.id);
    assert.equal(await count(), 0);
    await database.pool.query("TRUNCATE resource, resource_host RESTART IDENTITY");
  });

  it("serialises a dependent's registration against the needed row's removal", async () => {
    const store = new PgResourceStore(database.pool);
    for (let round = 0; round < 15; round += 1) {
      const cache = await store.register({
        kind: "cache",
        locator: path.resolve(`/srv/hail/cache/mirror-${String(round)}.git`),
        host: "worker-a",
        owner: { kind: "host", id: "worker-a" },
      });
      const [taken, borrower] = await Promise.allSettled([
        store.beginRelease(cache.id, { staleAfterMs: 60_000, ifVersion: cache.version }),
        store.register({
          kind: "workspace",
          locator: path.resolve(`/srv/hail/work/ws-${String(round)}`),
          host: "worker-a",
          owner: { kind: "job", id: String(round) },
          dependsOn: cache.id,
        }),
      ]);
      const removalWon = taken.status === "fulfilled" && taken.value !== null;
      const borrowWon = borrower.status === "fulfilled";
      assert.notEqual(removalWon, borrowWon, "exactly one of removal and borrowing must win");
    }
    await database.pool.query("TRUNCATE resource, resource_host RESTART IDENTITY");
  });
});

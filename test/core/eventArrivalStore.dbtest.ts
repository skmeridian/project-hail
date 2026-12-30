import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import { PgEventArrivalStore } from "../../src/core/eventArrivalStore.js";
import type { TestDatabase } from "./resources.support.js";
import { applyMigration, openTestDatabase } from "./resources.support.js";

const NOW = new Date("2031-03-04T12:00:00Z");
let database: TestDatabase;
before(async () => {
  database = await openTestDatabase("event_arrival");
  await applyMigration(database.pool, "259_event_arrival.sql");
});
after(async () => {
  await database.close();
});
beforeEach(async () => {
  await database.pool.query("TRUNCATE event_arrival");
});

describe("Postgres event arrival store", () => {
  it("keeps what a later look found when an earlier one ends after it", async () => {
    const store = new PgEventArrivalStore(database.pool);
    const good = { forgeId: "main", state: "ok", failed: 0, lost: 0, newestGoodAt: NOW } as const;
    await store.write({ ...good, lookedAt: NOW });
    const before = new Date(NOW.getTime() - 60_000);
    await store.unread("main", before);
    await store.write({ ...good, lookedAt: before, state: "failing", failed: 3 });
    const { rows } = await database.pool.query(
      "SELECT state, failed, looked_at FROM event_arrival",
    );
    assert.deepEqual(rows, [{ state: "ok", failed: 0, looked_at: NOW }]);
  });

  it("upserts one latest row per forge and leaves newest_good_at on unread", async () => {
    const store = new PgEventArrivalStore(database.pool);
    await store.write({
      forgeId: "main",
      lookedAt: NOW,
      state: "ok",
      failed: 0,
      lost: 0,
      newestGoodAt: NOW,
    });
    await store.unread("main", new Date(NOW.getTime() + 60_000));
    assert.deepEqual(await store.get("main"), {
      forgeId: "main",
      lookedAt: new Date(NOW.getTime() + 60_000),
      state: "unread",
      failed: 0,
      lost: 0,
      newestGoodAt: NOW,
    });
    await store.write({
      forgeId: "main",
      lookedAt: new Date(NOW.getTime() + 120_000),
      state: "failing",
      failed: 1,
      lost: 0,
      newestGoodAt: null,
    });
    assert.equal(
      (
        await database.pool.query<{ count: number }>(
          "SELECT count(*)::int AS count FROM event_arrival",
        )
      ).rows[0]?.count,
      1,
    );
    assert.equal((await store.get("main"))?.state, "failing");
  });
});

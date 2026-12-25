// The processed-event store against real Postgres: the uniqueness that makes
// concurrent ingest paths agree is a database constraint, which a fake cannot prove.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import { createProcessedEventStore } from "../../src/core/processedEventsPg.js";
import { DEFAULT_RETENTION_DAYS, retentionRules, runRetention } from "../../src/core/retention.js";
import { keyOf, processedEventStoreContract } from "./processedEvents.suite.js";
import type { TestDatabase } from "./resources.support.js";
import { applyMigration, openTestDatabase } from "./resources.support.js";

const NOW = new Date("2031-03-04T12:00:00Z");
const daysAgo = (days: number): Date => new Date(NOW.getTime() - days * 86_400_000);
const THREAD = "octo-org/widgets#7";

let database: TestDatabase;

before(async () => {
  database = await openTestDatabase("processed_event");
  for (const file of [
    "002_thread.sql",
    "017_thread_former_keys.sql",
    "140_processed_event.sql",
    "142_processed_event_thread.sql",
    "158_thread_closed.sql",
  ]) {
    await applyMigration(database.pool, file);
  }
});
after(async () => {
  await database.close();
});
beforeEach(async () => {
  await database.pool.query("TRUNCATE processed_event");
});

describe("Postgres processed-event store", () => {
  processedEventStoreContract(() => Promise.resolve(createProcessedEventStore(database.pool)));

  it("keeps the first delivery and time of a version", async () => {
    const store = createProcessedEventStore(database.pool);
    await store.record(keyOf(), "webhook-delivery", daysAgo(2), THREAD);
    await store.record(keyOf(), "poll-delivery", daysAgo(1), THREAD);
    const result = await database.pool.query<{ first_delivery_id: string; recorded_at: Date }>(
      "SELECT first_delivery_id, recorded_at FROM processed_event",
    );
    assert.equal(result.rows.length, 1);
    assert.equal(result.rows[0]?.first_delivery_id, "webhook-delivery");
    assert.equal(result.rows[0]?.recorded_at.toISOString(), daysAgo(2).toISOString());
  });

  it("can be migrated twice", async () => {
    for (const file of [
      "002_thread.sql",
      "017_thread_former_keys.sql",
      "140_processed_event.sql",
      "142_processed_event_thread.sql",
      "158_thread_closed.sql",
    ]) {
      await applyMigration(database.pool, file);
    }
    const store = createProcessedEventStore(database.pool);
    assert.equal(await store.record(keyOf(), "d", NOW, THREAD), true);
  });

  it("is pruned by the janitor's retention pass, oldest rows only", async () => {
    const store = createProcessedEventStore(database.pool);
    const keep = DEFAULT_RETENTION_DAYS.processedEvent ?? 30;
    await store.record(keyOf({ objectId: "comment:old" }), "d-old", daysAgo(keep + 1), THREAD);
    await store.record(keyOf({ objectId: "comment:new" }), "d-new", daysAgo(keep - 1), THREAD);

    const rules = retentionRules(DEFAULT_RETENTION_DAYS).filter(
      (rule) => rule.table === "processed_event",
    );
    assert.equal(rules.length, 1);
    const dry = await runRetention(database.pool, rules, { now: () => NOW, dryRun: true });
    assert.deepEqual(dry, [{ table: "processed_event", rows: 1, status: "done" }]);
    assert.equal(await store.has(keyOf({ objectId: "comment:old" })), true);

    const results = await runRetention(database.pool, rules, { now: () => NOW });
    assert.deepEqual(results, [{ table: "processed_event", rows: 1, status: "done" }]);
    assert.equal(await store.has(keyOf({ objectId: "comment:old" })), false);
    assert.equal(await store.has(keyOf({ objectId: "comment:new" })), true);
  });
});

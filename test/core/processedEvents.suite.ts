import assert from "node:assert/strict";
import { it } from "node:test";

import type { ProcessedEventKey, ProcessedEventStore } from "../../src/core/types.js";

/** An invented comment version. */
export function keyOf(patch: Partial<ProcessedEventKey> = {}): ProcessedEventKey {
  return {
    forgeId: "main",
    repo: "octo-org/widgets",
    objectId: "comment:9001",
    editVersion: "2026-03-01T10:31:00.000Z",
    ...patch,
  };
}

const AT = new Date("2026-03-01T10:32:00Z");

/**
 * The contract every `ProcessedEventStore` meets. Run against the in-memory
 * fake in the unit tests and against Postgres in the database tests, so the
 * fake cannot drift from the real store.
 */
export function processedEventStoreContract(make: () => Promise<ProcessedEventStore>): void {
  it("does not know a version until it is recorded, then knows it", async () => {
    const store = await make();
    assert.equal(await store.has(keyOf()), false);
    assert.equal(await store.record(keyOf(), "delivery-1", AT, "octo-org/widgets#7"), true);
    assert.equal(await store.has(keyOf()), true);
  });

  it("records a version once: a second record reports that it already existed", async () => {
    const store = await make();
    assert.equal(await store.record(keyOf(), "delivery-1", AT, "octo-org/widgets#7"), true);
    assert.equal(await store.record(keyOf(), "poll-delivery-2", AT, "octo-org/widgets#7"), false);
    assert.equal(await store.has(keyOf()), true);
  });

  it("keeps every part of the key apart", async () => {
    const store = await make();
    await store.record(keyOf(), "delivery-1", AT, "octo-org/widgets#7");
    const others: Partial<ProcessedEventKey>[] = [
      { forgeId: "second" },
      { repo: "octo-org/gadgets" },
      { objectId: "review:9001" },
      { objectId: "comment:9002" },
      // The comment was edited: a new version, taken in again.
      { editVersion: "2026-03-01T10:45:00.000Z" },
    ];
    for (const patch of others) {
      assert.equal(await store.has(keyOf(patch)), false, JSON.stringify(patch));
      assert.equal(
        await store.record(keyOf(patch), "d", AT, "octo-org/widgets#7"),
        true,
        JSON.stringify(patch),
      );
    }
  });

  it("lets exactly one of many concurrent recorders be first", async () => {
    const store = await make();
    const key = keyOf({ objectId: "comment:777" });
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, n) =>
        store.record(key, `delivery-${String(n)}`, AT, "octo-org/widgets#7"),
      ),
    );
    assert.equal(results.filter(Boolean).length, 1);
    assert.equal(await store.has(key), true);
  });
}

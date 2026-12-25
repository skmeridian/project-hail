// Atomic ingest against real Postgres: the processed key and the job are one
// transaction, so simultaneous webhook and poll arrivals of one object version
// enqueue it once. Only a real database can prove the locking.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import { ingestOnce } from "../../src/core/processedEvents.js";
import { createProcessedEventStore } from "../../src/core/processedEventsPg.js";
import { ownershipWriteFence } from "../../src/core/ownershipFence.js";
import { PgJobStore } from "../../src/core/queue.js";
import type { IngestResult, NewDelivery, NewJob } from "../../src/core/types.js";
import { stopNotice } from "./support/stopNotice.js";
import { openTestDb } from "./support/testDb.js";
import type { TestDb } from "./support/testDb.js";

const NOW = new Date("2031-03-04T12:00:00Z");

/** Ingest needs no lease: a store whose fence refuses everything still records deliveries. */
const ingestOnly = ownershipWriteFence(() => null);

let testDb: TestDb;

before(async () => {
  testDb = await openTestDb();
});
after(async () => {
  await testDb.close();
});
beforeEach(async () => {
  await testDb.db.query("TRUNCATE job, delivery, processed_event RESTART IDENTITY");
});

/** One review version as either ingest path reports it; only the delivery id differs. */
function arrival(deliveryId: string): { delivery: NewDelivery; job: NewJob } {
  const payload = {
    forgeId: "main",
    repo: "octo-org/widgets",
    action: "submitted",
    reviewId: "4242",
    editVersion: "2031-03-04T11:59:00Z",
  };
  return {
    delivery: {
      deliveryId,
      event: "pull_request_review",
      action: "submitted",
      repo: "octo-org/widgets",
      payload,
      forgeId: "main",
    },
    job: {
      kind: "review",
      threadKey: "octo-org/widgets#7",
      dedupeKey: "octo-org/widgets#7:review:4242",
      payload,
    },
  };
}

function ingest(deliveryId: string): Promise<IngestResult> {
  const deps = {
    jobs: new PgJobStore(testDb.db, { fence: ingestOnly, onExhausted: stopNotice }),
    processed: createProcessedEventStore(testDb.db),
    now: () => NOW,
  };
  const { delivery, job } = arrival(deliveryId);
  return ingestOnce(deps, delivery, [job]);
}

async function count(table: "job" | "delivery" | "processed_event"): Promise<number> {
  const result = await testDb.db.query<{ n: string }>(`SELECT count(*) AS n FROM ${table}`);
  return Number(result.rows[0]?.n);
}

describe("ingestOnce on Postgres", () => {
  it("turns 20 simultaneous webhook and poll arrivals of one event into exactly one job", async () => {
    const ids = Array.from({ length: 20 }, (_, n) =>
      n % 2 === 0
        ? `0f8c1d1e-0000-4000-8000-0000000000${String(n).padStart(2, "0")}`
        : `poll:review:4242:${String(n)}`,
    );
    const results = await Promise.all(ids.map((id) => ingest(id)));
    const taken = results.filter((result) => !result.duplicate);
    assert.equal(taken.length, 1);
    assert.equal(taken[0]?.jobs.length, 1);
    assert.equal(await count("job"), 1);
    // Exactly one delivery was accepted: the losers wrote nothing at all.
    assert.equal(await count("delivery"), 1);
    assert.equal(await count("processed_event"), 1);
  });

  it("still enqueues once after the first job has finished and left the queue", async () => {
    assert.equal((await ingest("webhook-1")).duplicate, false);
    // A finished job no longer merges a twin by dedupe key; only the processed key stops the second.
    await testDb.db.query("UPDATE job SET state = 'done', finished_at = now()");
    const late = await Promise.all(["poll:a", "poll:b", "webhook-2"].map((id) => ingest(id)));
    assert.equal(late.filter((result) => !result.duplicate).length, 0);
    assert.equal(await count("job"), 1);
  });

  it("rolls the processed key back with a failed enqueue, so the event is taken in when it returns", async () => {
    const { delivery, job } = arrival("webhook-1");
    const deps = {
      jobs: new PgJobStore(testDb.db, { fence: ingestOnly, onExhausted: stopNotice }),
      processed: createProcessedEventStore(testDb.db),
      now: () => NOW,
    };
    // A second job the database refuses (text cannot hold a NUL): the
    // transaction fails after the key was written.
    const refused: NewJob = { ...job, kind: "pr.edited", dedupeKey: "octo-org/widgets#7:\u0000" };
    await assert.rejects(ingestOnce(deps, delivery, [job, refused]));
    assert.equal(await count("processed_event"), 0);
    assert.equal(await count("job"), 0);
    assert.equal((await ingest("webhook-1")).duplicate, false);
    assert.equal(await count("job"), 1);
  });
});

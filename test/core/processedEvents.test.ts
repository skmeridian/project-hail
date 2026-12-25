import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  ingestOnce,
  normaliseEditVersion,
  processedEventKeyOf,
} from "../../src/core/processedEvents.js";
import type { IngestAdmission, IngestResult, NewDelivery, NewJob } from "../../src/core/types.js";
import { inMemoryTransaction } from "../fakes/memoryTx.js";
import { MemoryProcessedEventStore } from "../fakes/processedEventStore.js";
import { processedEventStoreContract } from "./processedEvents.suite.js";

const THREAD = "octo-org/widgets#7";

function commentJob(deliveryId: string, payload: Record<string, string> = {}): NewJob {
  return {
    kind: "comment",
    dedupeKey: `${THREAD}:comment:9001`,
    threadKey: THREAD,
    deliveryId,
    payload: {
      forgeId: "main",
      repo: "octo-org/widgets",
      action: "created",
      commentId: "9001",
      editVersion: "2026-03-01T10:31:00Z",
      ...payload,
    },
  };
}

function deliveryFor(job: NewJob): NewDelivery {
  return {
    deliveryId: job.deliveryId ?? "",
    event: "issue_comment",
    action: "created",
    repo: "octo-org/widgets",
    payload: job.payload,
    forgeId: "main",
  };
}

/** A queue that forgets finished jobs: every accepted delivery enqueues, as the real one does once the twin is done. */
class Queue {
  readonly deliveries = new Set<string>();
  readonly enqueued: NewJob[] = [];
  failNext = false;

  ingest(
    delivery: NewDelivery,
    jobs: readonly NewJob[],
    admit?: IngestAdmission,
  ): Promise<IngestResult> {
    return inMemoryTransaction(async (tx) => {
      if (admit !== undefined && !(await admit(tx))) {
        return { duplicate: true, deliveryId: delivery.deliveryId, jobs: [] };
      }
      // The enqueue fails after the admission wrote its keys, as a lost connection would.
      if (this.failNext) {
        this.failNext = false;
        throw new Error("queue unavailable");
      }
      const deliveryId = delivery.deliveryId;
      if (this.deliveries.has(deliveryId)) return { duplicate: true, deliveryId, jobs: [] };
      this.deliveries.add(deliveryId);
      this.enqueued.push(...jobs);
      const results = jobs.map((_, n) => ({ jobId: `${deliveryId}-${String(n)}`, created: true }));
      return { duplicate: false, deliveryId, jobs: results };
    });
  }
}

function rig() {
  const jobs = new Queue();
  const processed = new MemoryProcessedEventStore();
  const deps = { jobs, processed, now: () => new Date("2026-03-01T10:32:00Z") };
  const ingest = (job: NewJob) => ingestOnce(deps, deliveryFor(job), [job]);
  return { jobs, processed, ingest };
}

describe("processedEventKeyOf", () => {
  it("keys a comment and a review by forge, repository, object and edit version", () => {
    assert.deepEqual(processedEventKeyOf(commentJob("d")), {
      forgeId: "main",
      repo: "octo-org/widgets",
      objectId: "comment:9001",
      editVersion: "2026-03-01T10:31:00.000Z",
    });
    const review = {
      kind: "review" as const,
      payload: { forgeId: "main", repo: "octo-org/widgets", reviewId: "9001", editVersion: "7" },
    };
    assert.equal(processedEventKeyOf(review)?.objectId, "review:9001");
    assert.equal(processedEventKeyOf(review)?.editVersion, "7");
  });

  it("gives one version for one instant however the forge spells it", () => {
    const spellings = [
      "2026-03-01T10:31:00Z",
      "2026-03-01T10:31:00.000Z",
      "2026-03-01T10:31:00+00:00",
      "2026-03-01T12:31:00.000+02:00",
      " 2026-03-01T10:31:00Z ",
    ];
    for (const spelling of spellings) {
      assert.equal(normaliseEditVersion(spelling), "2026-03-01T10:31:00.000Z", spelling);
    }
    assert.equal(normaliseEditVersion("2026-03-01T10:31:01Z"), "2026-03-01T10:31:01.000Z");
    // Not a time: kept as it is.
    assert.equal(normaliseEditVersion("42"), "42");
    assert.equal(normaliseEditVersion("2026-03-01Tnonsense"), "2026-03-01Tnonsense");
  });

  it("has no key when any part is missing, for deletions and for state-shaped events", () => {
    for (const missing of ["forgeId", "repo", "commentId", "editVersion"]) {
      assert.equal(processedEventKeyOf(commentJob("d", { [missing]: "" })), null, missing);
    }
    assert.equal(processedEventKeyOf(commentJob("d", { editVersion: "  " })), null);
    assert.equal(processedEventKeyOf(commentJob("d", { action: "deleted" })), null);
    const head = { kind: "pr.synchronize" as const, payload: commentJob("d").payload };
    assert.equal(processedEventKeyOf(head), null);
  });
});

describe("ingestOnce", () => {
  it("takes the same comment version in once, whatever the delivery id", async () => {
    const { jobs, processed, ingest } = rig();
    const job = commentJob("0f8c1d1e-0000-4000-8000-000000000001");
    const viaWebhook = await ingest(job);
    assert.equal(viaWebhook.duplicate, false);
    // Retention keeps the record for as long as this pull request is open.
    assert.deepEqual(
      [...processed.rows.values()].map((row) => row.threadKey),
      [job.threadKey],
    );
    // The poll sees the same comment later, under its own delivery id and time spelling.
    const viaPoll = await ingest(
      commentJob("poll:comment:9001", { editVersion: "2026-03-01T10:31:00.000+00:00" }),
    );
    assert.deepEqual(viaPoll, { duplicate: true, deliveryId: "poll:comment:9001", jobs: [] });
    assert.equal(jobs.enqueued.length, 1);
    assert.equal(jobs.deliveries.has("poll:comment:9001"), false);
  });

  it("takes an edited comment in again", async () => {
    const { jobs, ingest } = rig();
    await ingest(commentJob("d-1"));
    const edited = await ingest(
      commentJob("d-2", { action: "edited", editVersion: "2026-03-01T10:45:00Z" }),
    );
    assert.equal(edited.duplicate, false);
    assert.equal(jobs.enqueued.length, 2);
  });

  it("always ingests an event that has no key", async () => {
    const { jobs, processed, ingest } = rig();
    await ingest(commentJob("d-1", { editVersion: "" }));
    await ingest(commentJob("d-2", { editVersion: "" }));
    assert.equal(jobs.enqueued.length, 2);
    assert.equal(processed.rows.size, 0);
  });

  it("records the version with the enqueue or not at all, so a failed enqueue loses nothing", async () => {
    const { jobs, processed, ingest } = rig();
    jobs.failNext = true;
    await assert.rejects(ingest(commentJob("d-1")), /queue unavailable/u);
    assert.equal(processed.rows.size, 0);
    // The same comment arrives again (a redelivery or the next poll) and is taken in.
    assert.equal((await ingest(commentJob("d-2"))).duplicate, false);
    assert.equal(jobs.enqueued.length, 1);
  });

  it("enqueues nothing when the record cannot be written", async () => {
    const { jobs, processed, ingest } = rig();
    processed.failNext = "record";
    await assert.rejects(ingest(commentJob("d-1")), /store unavailable/u);
    assert.equal(jobs.enqueued.length, 0);
    assert.equal(processed.rows.size, 0);
    // The delivery comes back and is taken in, once.
    assert.equal((await ingest(commentJob("d-1"))).duplicate, false);
    assert.equal((await ingest(commentJob("d-3"))).duplicate, true);
    assert.equal(jobs.enqueued.length, 1);
    assert.equal(processed.rows.size, 1);
  });

  it("decides inside the queue's transaction: simultaneous arrivals of one version enqueue once", async () => {
    const { jobs, processed, ingest } = rig();
    // A lookup that answers slowly is where a check-then-record sequence lets every arrival through.
    const has = processed.has.bind(processed);
    processed.has = async (key) => {
      const known = await has(key);
      await new Promise((resolve) => setImmediate(resolve));
      return known;
    };
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, n) =>
        ingest(commentJob(n % 2 === 0 ? `guid-${String(n)}` : `poll:comment:9001:${String(n)}`)),
      ),
    );
    assert.equal(results.filter((result) => !result.duplicate).length, 1);
    assert.equal(jobs.enqueued.length, 1);
    assert.equal(processed.rows.size, 1);
  });

  it("refuses a job store that ingests without consulting the admission", async () => {
    const processed = new MemoryProcessedEventStore();
    const ignoring = {
      ingest: (delivery: NewDelivery): Promise<IngestResult> =>
        Promise.resolve({ duplicate: false, deliveryId: delivery.deliveryId, jobs: [] }),
    };
    const job = commentJob("d-1");
    await assert.rejects(
      ingestOnce({ jobs: ignoring, processed, now: () => new Date(0) }, deliveryFor(job), [job]),
      /atomic ingest required/u,
    );
  });
});

describe("MemoryProcessedEventStore", () => {
  processedEventStoreContract(() => Promise.resolve(new MemoryProcessedEventStore()));
});

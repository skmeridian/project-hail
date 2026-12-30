import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createEventArrivalTask } from "../../src/pipeline/eventArrivalTask.js";
import type { EventArrivalRecord, EventArrivalStore } from "../../src/core/eventArrivalStore.js";
import type { RecentDeliveries, RecentDelivery } from "../../src/forge/types/webhook.js";

const now = new Date("2031-03-04T12:00:00Z");
const d = (guid: string, statusCode: number, minutes = 10): RecentDelivery => ({
  id: guid,
  guid,
  deliveredAt: new Date(now.getTime() - minutes * 60_000).toISOString(),
  redelivery: false,
  duration: 1,
  status: "completed",
  statusCode,
  event: "issues",
  action: "opened",
});
const all = (items: readonly RecentDelivery[], cutOff = false) => ({
  recentDeliveries: () => Promise.resolve({ items, cutOff }),
});
const run = async (source: { recentDeliveries?(): Promise<RecentDeliveries> }) => {
  const records: EventArrivalRecord[] = [];
  const events: { name: string; fields?: object }[] = [];
  const store: EventArrivalStore = {
    get: () => Promise.resolve(null),
    write: (record) => {
      records.push(record);
      return Promise.resolve();
    },
    unread: (forgeId, lookedAt) => {
      records.push({ forgeId, lookedAt, state: "unread", failed: 0, lost: 0, newestGoodAt: null });
      return Promise.resolve();
    },
  };
  const task = createEventArrivalTask({
    forges: [{ forgeId: "github", source }],
    known: () => Promise.resolve(new Set(["good"])),
    store,
    log: {
      event: (name, fields) => events.push({ name, ...(fields === undefined ? {} : { fields }) }),
      child: () => {
        throw new Error("unused");
      },
    },
  });
  const result = await task.run({
    clock: {
      now: () => now,
      sleep: () => Promise.resolve(),
      setTimer: () => ({ cancel: () => undefined }),
    },
    signal: new AbortController().signal,
    log: {
      event: () => undefined,
      child: () => {
        throw new Error("unused");
      },
    },
  });
  return { records, events, result };
};

describe("events.arrival task", () => {
  it("stores and logs ok and failing judgements", async () => {
    const ok = await run(all([d("good", 204)]));
    assert.equal(ok.records[0]?.state, "ok");
    assert.equal(ok.events[0]?.name, "events.arrival");
    const failing = await run(all([d("a", 500), d("b", 500)]));
    assert.equal(failing.records[0]?.state, "failing");
    assert.equal(failing.result.counts?.["failed"], 2);
  });

  it("stores unread when the feed read fails", async () => {
    const result = await run({
      recentDeliveries: () => Promise.reject(new Error("offline")),
    });
    assert.equal(result.records[0]?.state, "unread");
    assert.equal(result.result.counts?.["unread"], 1);
  });

  it("does not call it quiet when older events were not read", async () => {
    const stateOf = async (items: readonly RecentDelivery[], cutOff: boolean) =>
      (await run(all(items, cutOff))).records.map(({ state }) => state);
    assert.deepEqual(await stateOf([d("new", 500, 1)], true), ["unread"]);
    assert.deepEqual(await stateOf([d("new", 500, 1)], false), ["quiet"]);
    assert.deepEqual(await stateOf([d("good", 202)], true), ["ok"]);
  });

  it("does not call a feed that is absent", async () => {
    const result = await run({});
    assert.deepEqual(result.records, []);
  });
});

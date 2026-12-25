import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { alwaysClaim, createClaimGate } from "../../src/supervisor/claimGate.js";
import { FakeClock } from "../fakes/clock.js";
import { MemoryLogger } from "../fakes/logger.js";
import { MemoryGenerationStore } from "./memoryStores.js";

async function setup() {
  const store = new MemoryGenerationStore(new FakeClock());
  const log = new MemoryLogger();
  const generation = await store.create({ supervisor: "main", host: "h", version: "1" });
  const gate = createClaimGate({ store, generationId: generation.id, log });
  return { store, log, gate, id: generation.id };
}

describe("claim gate", () => {
  it("an unsupervised worker always claims", async () => {
    assert.equal(await alwaysClaim.directive(), "claim");
  });

  it("holds while probing, claims when live, drains when told", async () => {
    const { store, gate, id } = await setup();
    assert.equal(await gate.directive(), "hold");
    await store.transition(id, "starting", "probing");
    assert.equal(await gate.directive(), "hold");
    await store.transition(id, "probing", "live");
    assert.equal(await gate.directive(), "claim");
    await store.transition(id, "live", "draining");
    assert.equal(await gate.directive(), "drain");
  });

  it("checks in on every poll, so the row shows the worker is alive", async () => {
    const { store, gate, id } = await setup();
    assert.equal((await store.get(id))?.heartbeatAt, null);
    await gate.directive();
    assert.notEqual((await store.get(id))?.heartbeatAt, null);
  });

  it("holds, and does not drain, when the state cannot be read", async () => {
    const { store, log, gate, id } = await setup();
    await store.transition(id, "starting", "probing");
    await store.transition(id, "probing", "live");
    store.failNextCheckIn = new Error("connection lost");
    assert.equal(await gate.directive(), "hold");
    assert.deepEqual(log.names(), ["generation.checkin.failed"]);
    // The next successful read claims again: an outage is not a drain.
    assert.equal(await gate.directive(), "claim");
  });

  it("drain is sticky and logged once", async () => {
    const { store, log, gate, id } = await setup();
    await store.transition(id, "starting", "rejected");
    assert.equal(await gate.directive(), "drain");
    store.failNextCheckIn = new Error("must not be read again");
    assert.equal(await gate.directive(), "drain");
    assert.equal(await gate.directive(), "drain");
    assert.deepEqual(log.names(), ["generation.drain"]);
    assert.notEqual(store.failNextCheckIn, null);
  });

  it("drains when its generation is unknown", async () => {
    const store = new MemoryGenerationStore(new FakeClock());
    const gate = createClaimGate({ store, generationId: "404", log: new MemoryLogger() });
    assert.equal(await gate.directive(), "drain");
  });
});

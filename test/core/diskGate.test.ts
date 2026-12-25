import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { CHECKOUT_KINDS, DISK_ANSWER_MS, createDiskGate } from "../../src/core/diskGate.js";
import { LONG_KINDS } from "../../src/core/types.js";
import { FakeClock } from "../fakes/clock.js";

describe("the disk gate", () => {
  it("holds back what needs a checkout, and never the job that removes one", () => {
    for (const kind of LONG_KINDS) assert.ok(CHECKOUT_KINDS.includes(kind), kind);
    assert.ok(CHECKOUT_KINDS.includes("run.scan"));
    assert.ok(!CHECKOUT_KINDS.includes("run.cleanup-workspace"));
    assert.ok(!CHECKOUT_KINDS.includes("run.notice"));
  });

  it("asks again after a while, and follows the answer in both directions", async () => {
    const clock = new FakeClock();
    let accept = true;
    let asked = 0;
    const gate = createDiskGate(() => {
      asked += 1;
      return Promise.resolve({ accept });
    }, clock);
    assert.deepEqual(await gate(), []);
    accept = false;
    assert.deepEqual(await gate(), []);
    assert.equal(asked, 1);
    clock.advance(DISK_ANSWER_MS);
    assert.deepEqual(await gate(), CHECKOUT_KINDS);
    accept = true;
    clock.advance(DISK_ANSWER_MS);
    assert.deepEqual(await gate(), []);
  });

  it("does not remember a check that failed", async () => {
    let failing = true;
    const gate = createDiskGate(
      () => (failing ? Promise.reject(new Error("invented")) : Promise.resolve({ accept: true })),
      new FakeClock(),
    );
    await assert.rejects(gate());
    failing = false;
    assert.deepEqual(await gate(), []);
  });
});

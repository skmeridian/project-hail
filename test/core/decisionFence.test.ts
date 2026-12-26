import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { DecisionFence } from "../../src/core/decisionFence.js";
import { OwnershipLostError } from "../../src/core/ownershipFence.js";
import type { FenceTransaction } from "../../src/core/ownershipFence.js";

const T1 = "octo-org/widgets#1";
const T2 = "octo-org/gadgets#1";
const held = (epoch: number, id = "101") => ({
  repoId: `https://forge.example#id:${id}`,
  instanceId: "hail-a",
  epoch,
  share: { process: "process-1", since: "then" },
});
const only = (threadKey: string) => (key: string) => key === threadKey;

/** Records the epoch each check asked for; the database always agrees. */
function transaction(): FenceTransaction & { epochs: unknown[] } {
  const epochs: unknown[] = [];
  return {
    epochs,
    query: (text, params) => {
      if (text.includes("repo_ownership")) epochs.push(params[2]);
      return Promise.resolve({ rows: [{}] });
    },
  };
}

describe("DecisionFence", () => {
  it("refuses outside any work, before a lease is bound, and for another thread", async () => {
    const fence = new DecisionFence();
    const tx = transaction();
    await assert.rejects(fence.check(tx, T1), OwnershipLostError);
    await fence.run(async () => {
      await assert.rejects(fence.check(tx, T1), OwnershipLostError);
      fence.bind(held(3), only(T1));
      await fence.check(tx, T1);
      await assert.rejects(fence.check(tx, T2), OwnershipLostError);
    });
    await assert.rejects(fence.check(tx, T1), OwnershipLostError, "the work has ended");
    assert.deepEqual(tx.epochs, [3]);
    assert.throws(() => {
      fence.bind(held(3), only(T1));
    }, /outside any work/u);
  });

  it("keeps the lease bound first when the repository was lost and taken back", async () => {
    const fence = new DecisionFence();
    const tx = transaction();
    await fence.run(async () => {
      fence.bind(held(3), only(T1));
      fence.bind(held(5), only(T1));
      await fence.check(tx, T1);
    });
    assert.deepEqual(tx.epochs, [3]);
  });

  it("covers several repositories in one sweep", async () => {
    const fence = new DecisionFence();
    const tx = transaction();
    await fence.run(async () => {
      fence.bind(held(3, "101"), only(T1));
      fence.bind(held(7, "102"), only(T2));
      await fence.check(tx, T2);
      await fence.check(tx, T1);
    });
    assert.deepEqual(tx.epochs, [7, 3]);
  });

  it("keeps work on one thread apart, whether it runs side by side or inside other work", async () => {
    const fence = new DecisionFence();
    const tx = transaction();
    const work = (epoch: number) =>
      fence.run(async () => {
        fence.bind(held(epoch), only(T1));
        await new Promise((resolve) => setImmediate(resolve));
        await fence.check(tx, T1);
        await fence.run(() => assert.rejects(fence.check(tx, T1), OwnershipLostError));
      });
    await Promise.all([work(3), work(4)]);
    assert.deepEqual([...tx.epochs].sort(), [3, 4]);
  });
});

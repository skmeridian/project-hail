import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { JobFences } from "../../../src/cli/compose/jobFences.js";
import { OwnershipLostError } from "../../../src/core/ownershipFence.js";
import type { FenceTransaction } from "../../../src/core/ownershipFence.js";
import type { Lease } from "../../../src/core/types.js";

const THREAD = "main:octo-org/widgets#7";
const lease = (token: string): Lease => ({ jobId: "1", workerId: "w", attempt: 1, token });
const fence = (epoch: number) => ({
  repoId: "https://forge.example#id:11",
  instanceId: "a",
  epoch,
});

/** A database that holds the lease at one epoch. */
const heldAt = (epoch: number): FenceTransaction => ({
  query: (_text, params) => Promise.resolve({ rows: params[2] === epoch ? [{}] : [] }),
});

describe("JobFences", () => {
  it("lets a job write to its own thread under the epoch it was admitted with", async () => {
    const fences = new JobFences();
    fences.admit(THREAD, lease("t1"), fence(3));
    await fences.run(lease("t1"), async () => {
      await fences.check(heldAt(3), THREAD);
      await assert.rejects(fences.check(heldAt(4), THREAD), OwnershipLostError);
      await assert.rejects(fences.check(heldAt(3), "main:octo-org/widgets#8"), OwnershipLostError);
    });
  });

  it("refuses a write outside a job, and in a job that was not admitted", async () => {
    const fences = new JobFences();
    fences.admit(THREAD, lease("t1"), fence(3));
    await assert.rejects(fences.check(heldAt(3), THREAD), OwnershipLostError);
    await fences.run(lease("t2"), () =>
      assert.rejects(fences.check(heldAt(3), THREAD), OwnershipLostError),
    );
  });

  it("never lends a job the epoch of the one that replaced it on the same thread", async () => {
    const fences = new JobFences();
    let resume = (): void => undefined;
    const replaced = new Promise<void>((resolve) => {
      resume = resolve;
    });
    fences.admit(THREAD, lease("old"), fence(3));
    const old = fences.run(lease("old"), async () => {
      await replaced;
      await assert.rejects(fences.check(heldAt(4), THREAD), OwnershipLostError);
    });
    fences.admit(THREAD, lease("new"), fence(4));
    await fences.run(lease("new"), async () => {
      resume();
      await old;
      await fences.check(heldAt(4), THREAD);
    });
  });
});

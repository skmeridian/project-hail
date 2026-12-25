import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { JobFences } from "../../../src/cli/compose/jobFences.js";
import { OwnershipLostError } from "../../../src/core/ownershipFence.js";
import type { FenceTransaction } from "../../../src/core/ownershipFence.js";
import type { ClaimedJob, Job } from "../../../src/core/types.js";

const JOB: Job = {
  id: "1",
  kind: "comment",
  threadKey: "",
  dedupeKey: "invented",
  priority: 0,
  state: "claimed",
  attempts: 1,
  availableAt: new Date(0),
  createdAt: new Date(0),
  payload: {},
  outcome: null,
} as unknown as Job;
const THREAD = "main:octo-org/widgets#7";
const claim = (token: string, threadKey = THREAD): ClaimedJob => ({
  job: { ...JOB, threadKey },
  lease: { jobId: "1", workerId: "w", attempt: 1, token },
});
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
    fences.admit(claim("t1"), fence(3));
    await fences.run(claim("t1"), async () => {
      await fences.inJob(heldAt(3), THREAD);
      await assert.rejects(fences.inJob(heldAt(4), THREAD), OwnershipLostError);
      await assert.rejects(fences.inJob(heldAt(3), "main:octo-org/widgets#8"), OwnershipLostError);
    });
  });

  it("refuses a write outside a job, and in a job that was not admitted", async () => {
    const fences = new JobFences();
    fences.admit(claim("t1"), fence(3));
    await assert.rejects(fences.inJob(heldAt(3), THREAD), OwnershipLostError);
    await fences.run(claim("t2"), () =>
      assert.rejects(fences.inJob(heldAt(3), THREAD), OwnershipLostError),
    );
  });

  it("never lends a job the epoch of the one that replaced it on the same thread", async () => {
    const fences = new JobFences();
    let resume = (): void => undefined;
    const replaced = new Promise<void>((resolve) => {
      resume = resolve;
    });
    fences.admit(claim("old"), fence(3));
    const old = fences.run(claim("old"), async () => {
      await replaced;
      await assert.rejects(fences.inJob(heldAt(4), THREAD), OwnershipLostError);
    });
    fences.admit(claim("new"), fence(4));
    await fences.run(claim("new"), async () => {
      resume();
      await old;
      await fences.inJob(heldAt(4), THREAD);
    });
  });

  it("lets the worker record about a job after its handler ended, under that job's epoch", async () => {
    const fences = new JobFences();
    await assert.rejects(fences.afterJob(heldAt(3), THREAD), OwnershipLostError);
    fences.admit(claim("t1"), fence(3));
    await fences.run(claim("t1"), () => Promise.resolve());
    await fences.afterJob(heldAt(3), THREAD);
    await assert.rejects(fences.afterJob(heldAt(4), THREAD), OwnershipLostError);
  });

  it("forgets old admissions, so jobs whose handler never ran do not pile up", async () => {
    const fences = new JobFences();
    fences.admit(claim("t1"), fence(3));
    for (let n = 0; n < 1000; n += 1)
      fences.admit(claim("t", `octo-org/other#${String(n)}`), fence(3));
    await assert.rejects(fences.afterJob(heldAt(3), THREAD), OwnershipLostError);
  });
});

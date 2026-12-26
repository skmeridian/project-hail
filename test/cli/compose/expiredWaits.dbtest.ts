// The sweep takes up waits under the lease of the repository they belong to:
// real leases, real waits and a real queue, as the worker composes them.
import assert from "node:assert/strict";
import { after, before, beforeEach, it } from "node:test";

import { expiredWaitsSweep } from "../../../src/cli/compose/expiredWaits.js";
import { DecisionFence } from "../../../src/core/decisionFence.js";
import { createRepoOwnershipStore } from "../../../src/core/ownershipPg.js";
import { unfenced } from "../../../src/core/ownershipFence.js";
import { PgWaitStore } from "../../../src/core/waits.js";
import type { RepoRef } from "../../../src/forge/types.js";
import { openTestDb } from "../../core/support/testDb.js";
import type { TestDb } from "../../core/support/testDb.js";

const LEASE = "https://forge.example#id:";
const IDS: Record<string, string> = { "octo-org/widgets": "101", "octo-org/gadgets": "202" };
const repos: RepoRef[] = Object.keys(IDS).map((slug) => ({ forgeId: "main", slug }));
const leaseKeyOf = (repo: RepoRef): string => `${LEASE}${IDS[repo.slug] ?? ""}`;
const HOUR = 3_600_000;

let scratch: TestDb;
before(async () => {
  scratch = await openTestDb();
});
after(() => scratch.close());
beforeEach(async () => {
  await scratch.db.query("TRUNCATE job, thread_wait, thread, repo_ownership CASCADE");
  const waits = new PgWaitStore(scratch.db, { fence: unfenced("sets the scene") });
  const past = new Date(Date.now() - 1000);
  for (const slug of Object.keys(IDS)) {
    await waits.wait(`${slug}#7`, "a1b2c3d", "external-review-pending", ["comment"], past, {
      followUp: { kind: "run.external-review", payload: { headSha: "a1b2c3d" } },
    });
  }
});

const ownership = () => createRepoOwnershipStore(scratch.db, "process-1");

/** The sweep of one instance, over the leases as they are when it runs. */
function sweepOf(instanceId: string): () => Promise<number> {
  const decisions = new DecisionFence();
  return expiredWaitsSweep({
    ...{ decisions, repos, instanceId, leaseKeyOf, defaultForgeId: "main" },
    waits: new PgWaitStore(scratch.db, { fence: decisions.check }),
    now: () => new Date(),
    decide: async (repo) => {
      const held = await ownership().owner(leaseKeyOf(repo));
      return held?.instanceId === instanceId && held.share !== null
        ? { allowed: true, mode: "live", epoch: held.epoch, share: held.share }
        : { allowed: false, reason: "owned-by-another-instance" };
    },
  });
}
const queued = async (): Promise<unknown[]> =>
  (await scratch.db.query("SELECT thread_key, kind FROM job ORDER BY id")).rows;
const job = (slug: string) => ({ thread_key: `${slug}#7`, kind: "run.external-review" });

it("takes only the waits of repositories this instance holds, and leaves the others to their owner", async () => {
  await ownership().claim(`${LEASE}101`, "instance-a", HOUR);
  await ownership().claim(`${LEASE}202`, "instance-b", HOUR);
  assert.equal(await sweepOf("instance-a")(), 1);
  assert.deepEqual(await queued(), [job("octo-org/widgets")]);
  assert.equal(await sweepOf("instance-c")(), 0, "an instance that holds nothing takes nothing");
  assert.equal(await sweepOf("instance-b")(), 1);
  assert.deepEqual(await queued(), [job("octo-org/widgets"), job("octo-org/gadgets")]);
});

it("hands each wait over once, however many workers of one instance look at once", async () => {
  for (const id of Object.values(IDS)) await ownership().claim(`${LEASE}${id}`, "instance-a", HOUR);
  const counts = await Promise.all(Array.from({ length: 6 }, () => sweepOf("instance-a")()));
  assert.equal(
    counts.reduce((sum, count) => sum + count, 0),
    2,
  );
  assert.equal((await queued()).length, 2);
});

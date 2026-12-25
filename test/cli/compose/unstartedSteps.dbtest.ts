// Announces steps that wait for a worker nobody runs: real leases and a real queue.
import assert from "node:assert/strict";
import { after, before, beforeEach, it } from "node:test";

import { START_WITHIN_MS, unstartedStepsSweep } from "../../../src/cli/compose/unstartedSteps.js";
import { DecisionFence } from "../../../src/core/decisionFence.js";
import { createRepoOwnershipStore } from "../../../src/core/ownershipPg.js";
import { unfenced } from "../../../src/core/ownershipFence.js";
import { PgJobStore } from "../../../src/core/queue.js";
import type { JobKind } from "../../../src/core/types.js";
import type { RepoRef } from "../../../src/forge/types.js";
import { openTestDb } from "../../core/support/testDb.js";
import type { TestDb } from "../../core/support/testDb.js";

const WIDGET = "octo-org/widgets#7";
const GADGET = "octo-org/gadgets#7";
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
  await createRepoOwnershipStore(scratch.db).claim(`${LEASE}101`, "instance-a", 24 * HOUR);
});

const store = () =>
  new PgJobStore(scratch.db, { fence: unfenced("sets the scene"), onExhausted: () => [] });
const queue = (kind: JobKind, threadKey = WIDGET) =>
  store().enqueue({
    ...{ kind, threadKey, dedupeKey: `${threadKey}:${kind}`, payload: { headSha: "a1b2c3d" } },
  });
/** Makes everything queued so far look `hours` old. */
const age = (hours: number) =>
  scratch.db.query(
    `UPDATE job SET created_at = created_at - make_interval(hours => $1),
       available_at = available_at - make_interval(hours => $1),
       claimed_at = claimed_at - make_interval(hours => $1)`,
    [hours],
  );

/** One look of instance-a, which holds the widgets and not the gadgets. */
function sweep(): Promise<number> {
  const decisions = new DecisionFence();
  return unstartedStepsSweep({
    ...{ decisions, repos, leaseKeyOf, db: scratch.db, instanceId: "instance-a" },
    defaultForgeId: "main",
    jobs: new PgJobStore(scratch.db, { fence: decisions.check, onExhausted: () => [] }),
    now: () => new Date(),
    decide: async (repo) => {
      const held = await createRepoOwnershipStore(scratch.db).owner(leaseKeyOf(repo));
      return held?.instanceId === "instance-a"
        ? { allowed: true, mode: "live", epoch: held.epoch }
        : { allowed: false, reason: "owned-by-another-instance" };
    },
  })();
}
const notices = async () => (await store().list({ kinds: ["run.notice"] })).map((job) => job);

it("announces a step nobody started, once, and leaves it queued", async () => {
  await queue("run.internal-review");
  assert.equal(await sweep(), 0, "it has only just been queued");
  await age(START_WITHIN_MS / HOUR + 1);
  assert.equal(await sweep(), 1);
  const [notice] = await notices();
  assert.equal(notice?.threadKey, WIDGET);
  assert.equal(notice.payload["notice"], "step-waiting");
  assert.equal(notice.payload["reason"], "no-worker-for-internal-review");
  assert.equal(notice.payload["headSha"], "a1b2c3d");
  const claimed = await store().claim({ workerId: "w", includeKinds: ["run.notice"] });
  assert.ok(claimed !== null);
  assert.ok(await store().finish(claimed.lease, { kind: "done", summary: "posted" }));
  assert.equal(await sweep(), 0, "also after the message was posted");
  const [step] = await store().list({ kinds: ["run.internal-review"] });
  assert.equal(step?.state, "queued");
});

it("announces a step again when its notice failed for good, three times in all", async () => {
  await queue("run.internal-review");
  const limit = START_WITHIN_MS / HOUR + 1;
  await age(limit);
  const fail = () =>
    scratch.db.query(
      "UPDATE job SET state = 'failed', finished_at = now() WHERE kind = 'run.notice' AND state = 'queued'",
    );
  for (const time of [1, 2, 3]) {
    assert.equal(await sweep(), 1, `announcement ${String(time)}`);
    assert.equal(await sweep(), 0, "one is queued");
    await fail();
    assert.equal(await sweep(), 0, "not at once");
    await scratch.db.query(
      "UPDATE job SET finished_at = finished_at - make_interval(hours => $1) WHERE state = 'failed'",
      [limit],
    );
  }
  assert.equal(await sweep(), 0, "never a stream of messages");
  const told = await notices();
  assert.equal(told.length, 3);
  assert.match(JSON.stringify(told[0]?.payload), /--capabilities agent.*disk\.blocked/u);
});

it("says nothing while a worker with the capability is at work, here or on another pull request", async () => {
  await queue("run.fixer", "octo-org/widgets#8");
  await store().claim({ workerId: "w", includeKinds: ["run.fixer"] });
  await queue("run.internal-review");
  await age(9);
  assert.equal(await sweep(), 0, "one runs for a long time");
  await scratch.db.query("UPDATE job SET state = 'done' WHERE kind = 'run.fixer'");
  assert.equal(await sweep(), 1, "the last one started nine hours ago");
});

it("leaves alone what another instance holds, what waits for something else, and short jobs", async () => {
  await queue("run.internal-review", GADGET);
  await queue("run.merge");
  await queue("run.fixer");
  await scratch.db.query("UPDATE job SET wait_reason = 'runners-paused' WHERE kind = 'run.fixer'");
  await age(9);
  assert.equal(await sweep(), 0);
  await queue("run.measure");
  await age(9);
  assert.equal(await sweep(), 1);
  assert.deepEqual(
    (await notices()).map((job) => job.payload["reason"]),
    ["no-worker-for-measure"],
  );
});

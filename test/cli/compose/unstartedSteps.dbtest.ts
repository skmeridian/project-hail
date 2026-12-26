// Announces steps that wait for a worker nobody runs: real leases and a real queue.
import assert from "node:assert/strict";
import { after, before, beforeEach, it } from "node:test";

import { unstartedStepsSweep } from "../../../src/cli/compose/unstartedSteps.js";
import { DecisionFence } from "../../../src/core/decisionFence.js";
import { createRepoOwnershipStore } from "../../../src/core/ownershipPg.js";
import { unfenced } from "../../../src/core/ownershipFence.js";
import { PgJobStore } from "../../../src/core/queue.js";
import type { JobKind, WorkerMode } from "../../../src/core/types.js";
import { PgWorkerPresenceStore } from "../../../src/core/workerPresence.js";
import type { RepoRef } from "../../../src/forge/types.js";
import { openTestDb } from "../../core/support/testDb.js";
import type { TestDb } from "../../core/support/testDb.js";
import { MemoryLogger } from "../../fakes/logger.js";

const WIDGET = "octo-org/widgets#7";
const GADGET = "octo-org/gadgets#7";
const LEASE = "https://forge.example#id:";
const IDS: Record<string, string> = { "octo-org/widgets": "101", "octo-org/gadgets": "202" };
const repos: RepoRef[] = Object.keys(IDS).map((slug) => ({ forgeId: "main", slug }));
const leaseKeyOf = (repo: RepoRef): string => `${LEASE}${IDS[repo.slug] ?? ""}`;
const HOUR = 3_600_000;
const WITHIN = { noWorkerMs: HOUR / 2, busyMs: 2 * HOUR };

let scratch: TestDb;
before(async () => {
  scratch = await openTestDb();
});
after(() => scratch.close());
beforeEach(async () => {
  await scratch.db.query(
    "TRUNCATE job, thread_wait, thread, repo_ownership, worker_presence CASCADE",
  );
  await createRepoOwnershipStore(scratch.db, "process-1").claim(
    `${LEASE}101`,
    "instance-a",
    24 * HOUR,
  );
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
    `UPDATE job SET created_at = created_at - $1 * interval '1 hour',
       available_at = available_at - $1 * interval '1 hour',
       claimed_at = claimed_at - $1 * interval '1 hour'`,
    [hours],
  );
/** A worker that takes agent jobs, started and last seen that many hours ago. */
const worker = (id: string, mode: WorkerMode, started: number, seen: number, instance = "a") =>
  scratch.db.query(
    `INSERT INTO worker_presence (worker_id, instance_id, host, mode, capabilities, version,
                                  started_at, last_seen_at, ended_at)
     SELECT $1, 'instance-' || $5, 'host-a', $2, '{agent,workspace}', '1.2.3',
            now() - $3 * interval '1 hour', now() - $4 * interval '1 hour',
            CASE WHEN $4 > 0 THEN now() - $4 * interval '1 hour' END`,
    [id, mode, started, seen, instance],
  );

/** What instance-a, which holds the widgets and not the gadgets, looks with. One call is one look. */
function looks(
  log = new MemoryLogger(),
  now = () => new Date(),
  self = "short",
  listed = () => true,
): () => Promise<number> {
  const decisions = new DecisionFence();
  const sweep = unstartedStepsSweep({
    ...{ decisions, repos, leaseKeyOf, db: scratch.db, instanceId: "instance-a", now, log },
    ...{ within: WITHIN, presence: new PgWorkerPresenceStore(scratch.db), defaultForgeId: "main" },
    jobs: new PgJobStore(scratch.db, { fence: decisions.check, onExhausted: () => [] }),
    decide: async (repo) => {
      if (!listed()) return { allowed: false, reason: "not-listed" };
      const held = await createRepoOwnershipStore(scratch.db, "process-1").owner(leaseKeyOf(repo));
      return held?.instanceId === "instance-a" && held.share !== null
        ? { allowed: true, mode: "live", epoch: held.epoch, share: held.share }
        : { allowed: false, reason: "owned-by-another-instance" };
    },
  });
  return () => sweep(self);
}
const look = (): Promise<number> => looks()();
const notices = () => store().list({ kinds: ["run.notice"] });
const detail = async (): Promise<string> => JSON.stringify((await notices())[0]?.payload["detail"]);

it("says after half an hour that no worker is running, once, and leaves the step queued", async () => {
  await queue("run.internal-review");
  assert.equal(await look(), 0, "it has only just been queued");
  await age(0.6);
  assert.equal(await look(), 1);
  const [notice] = await notices();
  assert.equal(notice?.threadKey, WIDGET);
  assert.equal(notice.payload["notice"], "step-waiting");
  assert.equal(notice.payload["reason"], "step-not-started");
  assert.equal(notice.payload["headSha"], "a1b2c3d");
  assert.match(await detail(), /waiting for 3\d minutes\. No worker that can run it is running\./u);
  const claimed = await store().claim({ workerId: "w", includeKinds: ["run.notice"] });
  assert.ok(claimed !== null);
  assert.ok(await store().finish(claimed.lease, { kind: "done", summary: "posted" }));
  assert.equal(await look(), 0, "also after the message was posted");
  const [step] = await store().list({ kinds: ["run.internal-review"] });
  assert.equal(step?.state, "queued");
});

it("says after two hours that every worker is busy, and never that none is there", async () => {
  await worker("agent", "loop", 9, 0);
  await queue("run.internal-review");
  await age(1.9);
  assert.equal(await look(), 0);
  await age(0.2);
  assert.equal(await look(), 1);
  assert.match(
    await detail(),
    /waiting for 2 hours\. A worker that can run it is running, but none was free/u,
  );
});

it("waits for the next run where workers come on a schedule", async () => {
  await worker("night-1", "drain", 34, 33);
  await worker("night-2", "drain", 10, 9);
  await queue("run.internal-review");
  await age(20);
  assert.equal(await look(), 0);
  await age(29);
  assert.equal(await look(), 1);
  assert.match(await detail(), /are started on a schedule here, and none has taken it/u);
});

it("does not count a worker of another instance", async () => {
  await worker("other", "loop", 9, 0, "b");
  await queue("run.internal-review");
  await age(0.6);
  assert.equal(await look(), 1);
});

it("a loop that has only just started leaves the others the time to sign in", async () => {
  await queue("run.internal-review");
  await age(5);
  await worker("starting", "loop", 0, 0);
  await scratch.db.query("UPDATE worker_presence SET capabilities = '{}'");
  const starting = looks(new MemoryLogger(), () => new Date(), "starting");
  assert.equal(await starting(), 0);
  await scratch.db.query("UPDATE worker_presence SET started_at = now() - interval '6 minutes'");
  assert.equal(await starting(), 1);
});

it("leaves alone what another instance holds, what waits for something else, and short jobs", async () => {
  await queue("run.internal-review", GADGET);
  await queue("run.merge");
  await queue("run.fixer");
  await scratch.db.query("UPDATE job SET wait_reason = 'runners-paused' WHERE kind = 'run.fixer'");
  await age(9);
  assert.equal(await look(), 0);
  await queue("run.measure");
  await age(9);
  assert.equal(await look(), 1);
  assert.match(await detail(), /The step run\.measure /u);
});

it("says after two hours that a step waits for its agent's sign-in, though workers do take it", async () => {
  await worker("agent", "loop", 9, 0);
  await queue("run.fixer");
  // Taken, found the sign-in in use and put back; it looks again every few minutes.
  await scratch.db.query(
    "UPDATE job SET wait_reason = 'account-busy', claimed_at = now(), available_at = now()",
  );
  await scratch.db.query("UPDATE job SET created_at = now() - interval '110 minutes'");
  assert.equal(await look(), 0);
  await scratch.db.query("UPDATE job SET created_at = now() - interval '121 minutes'");
  assert.equal(await look(), 1);
  assert.match(await detail(), /a free place in the sign-in its agent uses/u);
  assert.equal(await look(), 0);
});

it("says nothing more, also not in the log, once the repository is taken out of the file", async () => {
  await queue("run.internal-review");
  await queue("run.fixer", "octo-org/widgets#8");
  await age(9);
  const log = new MemoryLogger();
  let listed = true;
  const sweep = looks(log, undefined, undefined, () => listed);
  assert.equal(await sweep(), 2);
  assert.equal(log.events.length, 1);
  await queue("run.measure", "octo-org/widgets#9");
  await age(9);
  listed = false;
  // A new process says at once what it has to say, so its silence is not the spacing.
  const fresh = new MemoryLogger();
  assert.equal(await looks(fresh, undefined, undefined, () => listed)(), 0);
  assert.equal(await sweep(), 0);
  assert.deepEqual([log.events.length, fresh.events.length], [1, 0]);
  assert.equal((await notices()).length, 2);
});

it("leaves alone a step behind another one of its own pull request", async () => {
  await queue("run.fixer");
  await store().claim({ workerId: "w", includeKinds: ["run.fixer"] });
  await queue("run.internal-review");
  await age(9);
  assert.equal(await look(), 0);
});

it("repeats itself in the log only, less and less often, for as long as it lasts", async () => {
  await queue("run.internal-review");
  await age(1);
  const log = new MemoryLogger();
  const start = Date.now();
  let minutes = 0;
  const sweep = looks(log, () => new Date(start + minutes * 60_000));
  const said: number[] = [];
  for (; minutes <= 30 * 60; minutes += 10) {
    const before = log.events.length;
    await sweep();
    if (log.events.length > before) said.push(minutes / 60);
  }
  assert.deepEqual(said, [0, 0.5, 1.5, 3.5, 7.5, 13.5, 19.5, 25.5]);
  const [first] = log.events;
  assert.equal(first?.name, "step.waiting");
  assert.equal(first.fields["workers"], "missing");
  assert.equal(first.fields["count"], 1);
  assert.equal((await notices()).length, 1);
});

it("announces a step again when its notice failed for good, three times in all", async () => {
  await queue("run.internal-review");
  await age(1);
  const failed = (hours: number) =>
    scratch.db.query(
      `UPDATE job SET state = 'failed', finished_at = now() - $1 * interval '1 hour'
       WHERE kind = 'run.notice'`,
      [hours],
    );
  for (const time of [1, 2, 3]) {
    assert.equal(await look(), 1, `announcement ${String(time)}`);
    assert.equal(await look(), 0, "one is queued");
    await failed(5);
    assert.equal(await look(), 0, "not at once");
    await failed(7);
  }
  assert.equal(await look(), 0, "never a stream of messages");
  assert.equal((await notices()).length, 3);
});

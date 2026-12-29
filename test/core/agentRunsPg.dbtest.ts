// The agent-run store against the migrated schema, together with the two
// readers of its table: the janitor's lease reader and database retention.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import { PgAgentRunStore } from "../../src/core/agentRunsPg.js";
import type { Db, SqlParam } from "../../src/core/db.js";
import { withDbRetry } from "../../src/core/db.js";
import { PgLeaseReader } from "../../src/core/leasesPg.js";
import { DEFAULT_RETENTION_DAYS, retentionRules, runRetention } from "../../src/core/retention.js";
import { unfenced } from "../../src/core/ownershipFence.js";
import { ownerKey } from "../../src/core/resources.js";
import type { StateStoreOptions } from "../../src/core/stateRows.js";
import { PgThreadStore } from "../../src/core/threads.js";
import type { AccountPlace, AgentRunEnd, NewAgentRun } from "../../src/core/types.js";
import { openTestDb } from "./support/testDb.js";
import type { TestDb } from "./support/testDb.js";

const KEY = "octo-org/widgets#7";
const EXITED: AgentRunEnd = { state: "exited", exitCode: 0, failure: null };
const LOST: AgentRunEnd = { state: "lost", exitCode: null, failure: "host-gone" };

let testDb: TestDb;

before(async () => {
  testDb = await openTestDb();
});
after(async () => {
  await testDb.close();
});
beforeEach(async () => {
  await testDb.db.query("TRUNCATE thread, agent_run, job, resource");
});

const store = (options: Partial<StateStoreOptions> = {}, db: Db = testDb.db): PgAgentRunStore =>
  new PgAgentRunStore(db, {
    isShadow: () => false,
    fence: unfenced("run store tests"),
    ...options,
  });

const run = (extra: Partial<NewAgentRun> = {}): NewAgentRun => ({
  jobId: "12",
  threadKey: KEY,
  role: "reviewer",
  runner: "alpha",
  model: null,
  effort: null,
  host: "host-a",
  resultPath: null,
  transcriptPath: null,
  ...extra,
});

/** A database whose first transaction commits and is then answered with a connection reset. */
function loseCommitOnce(inner: Db): Db {
  let armed = true;
  return {
    query: (text, params) => inner.query(text, params),
    transaction: async (fn) => {
      const result = await inner.transaction(fn);
      if (armed) {
        armed = false;
        throw Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
      }
      return result;
    },
    retry: (safety, fn) =>
      withDbRetry(safety, fn, { attempts: 3, delayMs: 0, sleep: () => Promise.resolve() }),
    close: () => Promise.resolve(),
  };
}

/** The janitor's readers take the driver's looser query signature. */
const driver = {
  query: (text: string, values?: unknown[]) => testDb.db.query(text, values as SqlParam[]),
};

async function count(): Promise<number> {
  return (await testDb.db.query("SELECT 1 FROM agent_run")).rowCount;
}

describe("PgAgentRunStore", () => {
  it("keeps the open tool call until it is told otherwise, and why the run ended", async () => {
    const { id } = await store().start(run());
    const since = new Date("2031-03-04T12:00:00Z");
    await store().touch(id, { state: "running", idleLimitMs: 600_000 });
    await store().touch(id, { tool: { name: "bash", since } });
    await store().touch(id, { lastActivityAt: since });
    const busy = await store().get(id);
    assert.deepEqual([busy?.tool, busy?.idleLimitMs], [{ name: "bash", since }, 600_000]);
    assert.equal(busy?.ended, null);
    await store().touch(id, { tool: null });
    assert.equal((await store().get(id))?.tool, null);
    await store().finish(id, { ...EXITED, ended: "silent" });
    assert.equal((await store().get(id))?.ended, "silent");
  });

  const place = (extra: Partial<AccountPlace> = {}): AccountPlace => ({
    ...{ account: "name:team", maxRuns: 1, everyHost: true, leaseMs: 300_000 },
    ...extra,
  });

  it("gives the last place of an account to one of many runs that ask at once", async () => {
    const runs = store();
    const asked = await Promise.all(
      Array.from({ length: 8 }, (_, n) =>
        runs.startWithin(run({ threadKey: `octo-org/widgets#${String(n + 1)}` }), place()),
      ),
    );
    const started = asked.filter((one) => one !== null);
    assert.equal(started.length, 1);
    assert.equal(await count(), 1, "a refused run leaves no row");
    await runs.finish(started[0]?.id ?? "", EXITED);
    assert.notEqual(await runs.startWithin(run(), place()), null, "an ended run gives it back");
  });

  it("counts a named account on every host and an unnamed one on its own", async () => {
    const runs = store();
    const onB = run({ host: "host-b" });
    const unnamed = place({ account: "dir:TOOL_HOME", everyHost: false });
    assert.notEqual(await runs.startWithin(run(), place()), null);
    assert.equal(await runs.startWithin(onB, place()), null);
    assert.notEqual(await runs.startWithin(run(), place({ account: "name:other" })), null);
    assert.notEqual(await runs.startWithin(run(), unnamed), null);
    assert.equal(await runs.startWithin(run(), unnamed), null);
    assert.notEqual(await runs.startWithin(onB, unnamed), null);
    assert.notEqual(await runs.startWithin(run(), place({ maxRuns: null })), null, "no limit");
    assert.notEqual(await runs.startWithin(run(), place({ maxRuns: 3 })), null, "two are open");
    assert.equal(await runs.startWithin(run(), place({ maxRuns: 3 })), null);
  });

  it("does not count a run against itself when its start is sent again", async () => {
    const started = await store({}, loseCommitOnce(testDb.db)).startWithin(run(), place());
    assert.notEqual(started, null);
    assert.equal(await count(), 1);
  });

  it("frees the place of a crashed worker's run as soon as the lease of its job has run out", async () => {
    const runs = store();
    const claimed = await testDb.db.query<{ id: string }>(
      `INSERT INTO job (kind, dedupe_key, thread_key, state, claimed_at, heartbeat_at)
       VALUES ('run.fix', 'crash', $1, 'claimed', now(), now()) RETURNING id::text`,
      [KEY],
    );
    const jobId = claimed.rows[0]?.id ?? assert.fail();
    const silentFor = (table: string, minutes: number) =>
      testDb.db.query(
        `UPDATE ${table} SET heartbeat_at = now() - make_interval(mins => ${String(minutes)})`,
      );
    const crashed = await runs.startWithin(run({ jobId }), place());
    assert.notEqual(crashed, null);

    await silentFor("agent_run", 60);
    await silentFor("job", 4);
    assert.equal(await runs.startWithin(run(), place()), null, "a quiet agent, its worker alive");
    await silentFor("job", 6);
    assert.notEqual(await runs.startWithin(run(), place()), null, "no cleaning pass has run");
    assert.equal((await runs.get(crashed?.id ?? ""))?.finishedAt, null);
  });

  it("keeps the place while the ledger has a process of the run, until it is gone or expires", async () => {
    const runs = store();
    const crashed = await runs.startWithin(run(), place());
    await testDb.db.query(
      `INSERT INTO resource (kind, locator, host, owner_kind, owner_id, created_at, expires_at,
                             last_used_at, updated_at)
       VALUES ('process', '4242', 'host-a', 'run', $1, now() - interval '10 hours',
               now() - interval '7 hours', now(), now())`,
      [crashed?.id ?? ""],
    );
    // Three hours, by a worker whose clock is ten hours slow.
    await testDb.db.query("UPDATE agent_run SET heartbeat_at = now() - interval '1 hour'");
    assert.equal(await runs.startWithin(run(), place()), null, "the lease is over, the agent not");
    assert.equal((await runs.markLost(600)).length, 1);
    assert.equal(await runs.startWithin(run(), place()), null, "nor by ending the run's row");
    await testDb.db.query("UPDATE resource SET state = 'released', released_at = now()");
    const next = await runs.startWithin(run(), place());
    assert.notEqual(next, null, "its process has ended");

    await runs.finish(next?.id ?? "", EXITED);
    await testDb.db.query("UPDATE resource SET state = 'active', released_at = NULL");
    assert.equal(await runs.startWithin(run(), place()), null, "it counts again");
    await testDb.db.query("UPDATE agent_run SET started_at = now() - interval '181 minutes'");
    assert.notEqual(await runs.startWithin(run(), place()), null, "a host that never came back");
  });

  it("says which runs belong to an open pull request", async () => {
    const other = "octo-org/widgets#8";
    const open = await store().start(run());
    const closed = await store().start(run({ threadKey: other }));
    await testDb.db.query(
      `INSERT INTO thread (thread_key, repo, pr, closed_at)
       VALUES ($1, 'octo-org/widgets', 7, NULL), ($2, 'octo-org/widgets', 8, now())
       ON CONFLICT (thread_key) DO UPDATE SET closed_at = EXCLUDED.closed_at`,
      [KEY, other],
    );
    const found = await store().openRuns([open.id, closed.id]);
    assert.deepEqual([...found], [[open.id, KEY]]);
  });

  it("records a run before it is spawned and returns the stored row", async () => {
    const runs = store();
    const input = run({ model: "m-1", resultPath: "C:\\scratch\\r.json", transcriptPath: "/t/1" });
    const started = await runs.start(input);
    const { id, startedAt, heartbeatAt, ...rest } = started;
    assert.ok(id !== "" && startedAt instanceof Date && heartbeatAt instanceof Date);
    assert.deepEqual(rest, {
      ...input,
      pid: null,
      state: "starting",
      lastActivityAt: null,
      finishedAt: null,
      exitCode: null,
      failure: null,
      tool: null,
      idleLimitMs: null,
      ended: null,
    });
    assert.deepEqual(await runs.get(id), started);
    assert.equal(await runs.get("no-such-run"), null);
  });

  it("applies progress, and a late heartbeat does not move the last activity back", async () => {
    const runs = store();
    const { id, heartbeatAt } = await runs.start(run());
    const recent = new Date("2026-01-02T03:04:05.000Z");
    // The largest process id and exit code Windows can report.
    assert.equal(
      await runs.touch(id, { pid: 4_294_967_295, state: "running", lastActivityAt: recent }),
      true,
    );
    await runs.touch(id, { lastActivityAt: new Date(recent.getTime() - 60_000) });
    await runs.touch(id);
    const now = await runs.get(id);
    assert.deepEqual(
      [now?.pid, now?.state, now?.lastActivityAt],
      [4_294_967_295, "running", recent],
    );
    assert.ok((now?.heartbeatAt.getTime() ?? 0) > heartbeatAt.getTime());
    await runs.finish(id, { state: "killed", exitCode: 4_294_967_295, failure: "timeout" });
    assert.equal((await runs.get(id))?.exitCode, 4_294_967_295);
  });

  it("keeps the first end, and a finished run is not touched again", async () => {
    const runs = store();
    const { id } = await runs.start(run());
    await runs.finish(id, EXITED);
    const ended = await runs.get(id);
    await runs.finish(id, LOST);
    assert.equal(await runs.touch(id, { state: "running", pid: 1 }), false);
    assert.deepEqual(await runs.get(id), ended);
    assert.equal(ended?.state, "exited");
    assert.equal(await runs.touch("no-such-run"), false);
    await runs.finish("no-such-run", EXITED);
  });

  it("keeps one whole end when several arrive at once with heartbeats", async () => {
    const runs = store();
    const { id } = await runs.start(run());
    await Promise.all(
      Array.from({ length: 12 }, (_, index) =>
        index % 3 === 0
          ? runs.touch(id, { state: "running" })
          : runs.finish(id, index % 3 === 1 ? EXITED : LOST),
      ),
    );
    const { state, exitCode, failure } = (await runs.get(id)) ?? {};
    assert.ok(state === "exited" || state === "lost");
    assert.deepEqual({ state, exitCode, failure }, state === "exited" ? EXITED : LOST);
  });

  it("records one run when the answer to its start was lost", async () => {
    const started = await store({}, loseCommitOnce(testDb.db)).start(run());
    assert.equal(await count(), 1);
    assert.deepEqual(await store().get(started.id), started);
  });

  it("lists unfinished runs, optionally of one host", async () => {
    const runs = store();
    const a = await runs.start(run());
    const b = await runs.start(run({ host: "host-b" }));
    await runs.finish((await runs.start(run())).id, EXITED);
    const ids = async (host?: string) => (await runs.listActive(host)).map((entry) => entry.id);
    assert.deepEqual(await ids(), [a.id, b.id]);
    assert.deepEqual(await ids("host-b"), [b.id]);
    assert.deepEqual(await ids("host-c"), []);
  });

  it("marks the mode of a run, and ends it after the mode changed", async () => {
    const { id } = await store({ isShadow: () => true }).start(run());
    await store().start(run());
    const rows = await testDb.db.query<{ shadow: boolean }>(
      "SELECT shadow FROM agent_run ORDER BY started_at",
    );
    assert.deepEqual(
      rows.rows.map((row) => row.shadow),
      [true, false],
    );
    const live = store();
    assert.equal((await live.listActive()).length, 2);
    assert.equal(await live.touch(id), true);
    await live.finish(id, EXITED);
    assert.equal((await live.get(id))?.state, "exited");
  });

  it("fences starts and heartbeats, but lets a worker without a lease end its run", async () => {
    const { id, heartbeatAt } = await store().start(run());
    const fenced: string[] = [];
    const stale = store({
      fence: async (tx, threadKey) => {
        await tx.query("SELECT 1", []);
        fenced.push(threadKey);
        throw new Error("stale lease");
      },
    });
    await assert.rejects(stale.start(run()), /stale lease/u);
    await assert.rejects(stale.touch(id), /stale lease/u);
    assert.deepEqual(fenced, [KEY, KEY]);
    assert.equal(await count(), 1);
    assert.deepEqual((await store().get(id))?.heartbeatAt, heartbeatAt);
    await stale.finish(id, EXITED);
    assert.equal((await store().get(id))?.state, "exited");
  });

  it("follows its pull request through a repository rename", async () => {
    const threads = new PgThreadStore(testDb.db, { fence: unfenced("a store test") });
    await threads.ensure("octo-org/gadgets#7", "octo-org/gadgets", 7, "repo-42");
    const { id } = await store().start(run({ threadKey: "octo-org/gadgets#7" }));
    await threads.ensure(KEY, "octo-org/widgets", 7, "repo-42");
    assert.equal((await store().get(id))?.threadKey, KEY);
    assert.equal(await store().touch(id), true);
  });
});

describe("runs whose host has gone", () => {
  const STALE = 300;

  /** A job claimed ten minutes ago and a run started under that claim; ages in seconds. */
  async function supervised(jobBeat: number, runBeat: number): Promise<string> {
    const job = await testDb.db.query<{ id: string }>(
      `INSERT INTO job (thread_key, kind, dedupe_key, state, claimed_by, lease_token, claimed_at, heartbeat_at)
       VALUES ($1, 'run.fixer', 'k', 'claimed', 'w', gen_random_uuid()::text, now() - interval '10 minutes',
               now() - make_interval(secs => $2))
       RETURNING id::text AS id`,
      [KEY, jobBeat],
    );
    const { id } = await store().start(run({ jobId: job.rows[0]?.id ?? "" }));
    await testDb.db.query(
      `UPDATE agent_run SET started_at = now() - interval '9 minutes',
              heartbeat_at = now() - make_interval(secs => $2) WHERE id = $1`,
      [id, runBeat],
    );
    return id;
  }

  beforeEach(async () => {
    await testDb.db.query("TRUNCATE job");
  });

  it("are ended once both the job's lease and the run's heartbeat have expired", async () => {
    const id = await supervised(400, 400);
    assert.deepEqual(await store().markLost(STALE), [id]);
    const ended = await store().get(id);
    assert.deepEqual([ended?.state, ended?.failure, ended?.exitCode], ["lost", "host-gone", null]);
    assert.deepEqual(await store().markLost(STALE), []);
    assert.deepEqual(await new PgLeaseReader(driver).liveOwners([{ kind: "run", id }]), []);
  });

  it("are kept while either one is live", async () => {
    await supervised(10, 400);
    assert.deepEqual(await store().markLost(STALE), [], "a quiet agent under a live worker");
    await testDb.db.query("TRUNCATE job");
    await testDb.db.query("TRUNCATE agent_run");
    await supervised(400, 10);
    assert.deepEqual(await store().markLost(STALE), [], "a live run under a silent claim");
  });

  it("are ended when the job is back in the queue, finished, deleted or claimed anew", async () => {
    for (const change of [
      "UPDATE job SET state = 'queued', claimed_by = NULL, lease_token = NULL, claimed_at = NULL, heartbeat_at = NULL",
      "UPDATE job SET state = 'done', lease_token = NULL, finished_at = now()",
      "DELETE FROM job",
      "UPDATE job SET claimed_at = now(), heartbeat_at = now()",
    ]) {
      const id = await supervised(10, 400);
      await testDb.db.query(change);
      assert.deepEqual(await store().markLost(STALE), [id], change);
      await testDb.db.query("TRUNCATE job");
    }
  });

  it("are ended by one of several janitors, and a run that ended itself keeps its end", async () => {
    const id = await supervised(400, 400);
    const done = await store().start(run());
    await store().finish(done.id, EXITED);
    const ended = await Promise.all(Array.from({ length: 6 }, () => store().markLost(STALE)));
    assert.deepEqual(ended.flat(), [id]);
    assert.equal((await store().get(done.id))?.state, "exited");
  });
});

describe("readers of agent_run", () => {
  it("names the worker behind a run and a job, only while their own claim stands", async () => {
    await testDb.db.query("TRUNCATE job");
    const job = await testDb.db.query<{ id: string }>(
      `INSERT INTO job (thread_key, kind, dedupe_key, state, attempts, claimed_by, lease_token, claimed_at, heartbeat_at)
       VALUES ($1, 'run.fixer', 'k', 'claimed', 1, 'host-a:4000:gen', gen_random_uuid()::text, now(), now())
       RETURNING id::text AS id`,
      [KEY],
    );
    const jobId = job.rows[0]?.id ?? "";
    const runs = store();
    const mine = { kind: "run", id: (await runs.start(run({ jobId }))).id } as const;
    const ended = { kind: "run", id: (await runs.start(run({ jobId }))).id } as const;
    await runs.finish(ended.id, EXITED);
    const alone = { kind: "run", id: (await runs.start(run())).id } as const;
    const claim = { kind: "job", id: jobId, lease: "1" } as const;
    const earlier = { kind: "job", id: jobId, lease: "0" } as const;
    const owners = [mine, ended, alone, claim, earlier];
    const leases = new PgLeaseReader(driver);
    const worker = "host-a:4000:gen";
    assert.deepEqual(
      [...(await leases.workersOf(owners))],
      [
        [ownerKey(mine), worker],
        [ownerKey(claim), worker],
      ],
    );
    await testDb.db.query("UPDATE job SET claimed_at = now() + interval '1 minute'");
    assert.equal((await leases.workersOf([mine])).size, 0, "a later claim is another worker's");
    await testDb.db.query("TRUNCATE job");
    assert.equal((await leases.workersOf(owners)).size, 0);
  });

  it("a run is ended as lost once, and never after it ended by itself", async () => {
    const runs = store();
    const open = (await runs.start(run())).id;
    const done = (await runs.start(run())).id;
    await runs.finish(done, EXITED);
    for (const id of [open, done]) await runs.endLost(id);
    const states = await Promise.all([open, done].map(async (id) => (await runs.get(id))?.state));
    assert.deepEqual(states, ["lost", "exited"]);
  });

  it("the janitor sees a run as alive until it has ended", async () => {
    const runs = store();
    const starting = { kind: "run", id: (await runs.start(run())).id } as const;
    const running = { kind: "run", id: (await runs.start(run())).id } as const;
    const ended = { kind: "run", id: (await runs.start(run())).id } as const;
    await runs.touch(running.id, { state: "running" });
    await runs.finish(ended.id, LOST);
    assert.deepEqual(await new PgLeaseReader(driver).liveOwners([starting, running, ended]), [
      starting,
      running,
    ]);
  });

  it("the janitor sees a job as alive while a run it started has not ended", async () => {
    // The checkout is the job's, the process that writes in it the run's.
    const runs = store();
    const { id } = await runs.start({ ...run(), jobId: "900001" });
    const job = { kind: "job", id: "900001", lease: "1" } as const;
    const other = { kind: "job", id: "900002" } as const;
    const leases = new PgLeaseReader(driver);
    assert.deepEqual(await leases.liveOwners([job, other]), [job]);
    await runs.finish(id, LOST);
    assert.deepEqual(await leases.liveOwners([job, other]), []);
  });

  it("retention deletes only runs that ended before the limit", async () => {
    const runs = store();
    const active = await runs.start(run());
    const recent = await runs.start(run());
    const old = await runs.start(run());
    await runs.finish(recent.id, EXITED);
    await runs.finish(old.id, EXITED);
    await testDb.db.query("UPDATE agent_run SET started_at = now() - interval '400 days'");
    await testDb.db.query(
      "UPDATE agent_run SET finished_at = now() - interval '399 days' WHERE id = $1",
      [old.id],
    );
    const rules = retentionRules(DEFAULT_RETENTION_DAYS).filter(
      (rule) => rule.table === "agent_run",
    );
    await runRetention(driver, rules, { now: () => new Date() });
    assert.equal(await runs.get(old.id), null);
    assert.ok((await runs.get(active.id)) !== null && (await runs.get(recent.id)) !== null);
  });
});

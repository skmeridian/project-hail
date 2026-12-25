// The rows of worker processes against a real Postgres.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import type { JobNeed, WorkerMode } from "../../src/core/types.js";
import { PgWorkerPresenceStore } from "../../src/core/workerPresence.js";
import type { WorkerSelf } from "../../src/core/workerPresence.js";
import { openTestDb } from "./support/testDb.js";
import type { TestDb } from "./support/testDb.js";

let testDb: TestDb;
before(async () => {
  testDb = await openTestDb();
});
after(async () => {
  await testDb.close();
});
beforeEach(async () => {
  await testDb.db.query("TRUNCATE worker_presence");
});

const self = (workerId: string, mode: WorkerMode, needs: readonly JobNeed[] = []): WorkerSelf => ({
  ...{ workerId, instanceId: "hail-a", host: "host-a", mode, version: "1.2.3" },
  capabilities: new Set(needs),
});
/** A store as a new process has it. */
const store = (): PgWorkerPresenceStore => new PgWorkerPresenceStore(testDb.db);
const age = (workerId: string, by: string): Promise<unknown> =>
  testDb.db.query(
    "UPDATE worker_presence SET last_seen_at = now() - $2::interval WHERE worker_id = $1",
    [workerId, by],
  );
const seen = async (): Promise<[string, boolean, boolean][]> =>
  (await store().list())
    .map((row): [string, boolean, boolean] => [row.workerId, row.alive, row.endedAt !== null])
    .sort(([a], [b]) => a.localeCompare(b));

describe("PgWorkerPresenceStore", () => {
  it("says who a process is and what it can take", async () => {
    await store().announce(self("w1", "loop", ["workspace", "agent"]));
    const [row, ...others] = await store().list();
    assert.deepEqual(others, []);
    assert.ok(row !== undefined);
    const { startedAt, lastSeenAt, ...rest } = row;
    assert.deepEqual(rest, {
      ...self("w1", "loop", ["agent", "workspace"]),
      ...{ endedAt: null, alive: true },
    });
    assert.equal(startedAt.getTime(), lastSeenAt.getTime());
  });

  it("a silent process counts as gone after some minutes, and is back with its next sign", async () => {
    const mine = store();
    await mine.announce(self("w1", "loop"));
    await age("w1", "4 minutes");
    assert.deepEqual(await seen(), [["w1", true, false]]);
    await age("w1", "6 minutes");
    assert.deepEqual(await seen(), [["w1", false, false]]);
    await mine.announce(self("w1", "loop"));
    assert.deepEqual(await seen(), [["w1", true, false]]);
    // A row somebody removed is written again.
    await testDb.db.query("DELETE FROM worker_presence");
    await mine.announce(self("w1", "loop"));
    assert.deepEqual(await seen(), [["w1", true, false]]);
  });

  /** A process that is gone: it was started, and last seen, `ago` before now. */
  const gone = (id: string, mode: WorkerMode, ago: string, host = "host-a", ended = true) =>
    testDb.db.query(
      `INSERT INTO worker_presence (worker_id, instance_id, host, mode, capabilities, version,
                                    started_at, last_seen_at, ended_at)
       SELECT $1, 'hail-a', $4, $2, '{agent}', '1.2.3', at, at, CASE WHEN $5 THEN at END
       FROM (SELECT now() - $3::interval AS at) AS then`,
      [id, mode, ago, host, ended],
    );
  const ids = async (): Promise<string[]> => (await seen()).map(([id]) => id);

  it("a clean stop writes the end, in every mode", async () => {
    for (const mode of ["loop", "once", "drain"] as const) {
      await store().announce(self(mode, mode));
      await store().leave(self(mode, mode));
    }
    assert.deepEqual(await seen(), [
      ["drain", false, true],
      ["loop", false, true],
      ["once", false, true],
    ]);
  });

  it("a starting process keeps the last two of each kind that are gone, and all that live", async () => {
    await gone("once-1", "once", "3 hours");
    await gone("once-2", "once", "2 hours", "host-a", false);
    await gone("once-3", "once", "1 hour");
    await gone("other-host", "once", "4 hours", "host-b");
    await gone("other-mode", "drain", "5 hours");
    await gone("long-ago", "drain", "36 days");
    await store().announce(self("live-1", "once", ["agent"]));
    await store().announce(self("live-2", "once", ["agent"]));
    await store().announce(self("live-3", "once", ["agent"]));
    assert.deepEqual(await ids(), [
      ...["live-1", "live-2", "live-3", "once-2", "once-3", "other-host", "other-mode"],
    ]);
  });

  it("stays bounded where every run has a host name of its own", async () => {
    for (let run = 1; run <= 60; run += 1) {
      await gone(`run-${String(run)}`, "once", `${String(run)} hours`, `pod-${String(run)}`);
    }
    await store().announce(self("w1", "loop"));
    const kept = await ids();
    assert.equal(kept.length, 51);
    assert.ok(kept.includes("run-1") && kept.includes("run-50") && !kept.includes("run-51"));
  });
});

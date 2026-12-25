// The log of ended waits against a real Postgres: a trigger fills it, so
// every way a wait can end has to be tried.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import type { SqlParam } from "../../src/core/db.js";
import { unfenced } from "../../src/core/ownershipFence.js";
import { retentionRules, DEFAULT_RETENTION_DAYS, runRetention } from "../../src/core/retention.js";
import { PgThreadStore } from "../../src/core/threads.js";
import { PgWaitLog } from "../../src/core/waitLog.js";
import { PgWaitStore } from "../../src/core/waits.js";
import { openTestDb } from "./support/testDb.js";
import type { TestDb } from "./support/testDb.js";

const KEY = "octo-org/widgets#7";
const fence = unfenced("wait log tests without an owner");
const HOUR = 3_600_000;

let testDb: TestDb;
let waits: PgWaitStore;
let log: PgWaitLog;

/** The janitor's readers take the driver's looser query signature. */
const driver = {
  query: (text: string, values?: unknown[]) => testDb.db.query(text, values as SqlParam[]),
};

before(async () => {
  testDb = await openTestDb();
  waits = new PgWaitStore(testDb.db, { fence });
  log = new PgWaitLog(testDb.db);
});
after(() => testDb.close());
beforeEach(() => testDb.db.query(`TRUNCATE thread, thread_wait, wait_log, job`));

const park = (reason: string, expiresAt?: Date) =>
  waits.wait(KEY, "h1", reason, ["command"], expiresAt, { onExpiry: "notice" });
/** Moves the start of every open wait an hour back. */
const anHourAgo = () =>
  testDb.db.query(`UPDATE thread_wait SET created_at = created_at - interval '1 hour'`);

describe("PgWaitLog", () => {
  for (const [name, end] of [
    ["resumed", () => waits.resume(KEY, "command", "h1")],
    ["dropped as stale", () => waits.resume(KEY, "command", "h2")],
    ["expired", () => waits.takeExpired(new Date(Date.now() + 48 * HOUR), 10)],
    ["cleared", () => waits.clear(KEY)],
  ] as const) {
    it(`remembers a wait that was ${name}`, async () => {
      await park("checks");
      await anHourAgo();
      await end();
      assert.deepEqual(await waits.list(KEY), []);
      const [pause, ...rest] = await log.pauses(KEY);
      assert.deepEqual(rest, []);
      assert.ok(pause !== undefined);
      const length = pause.to.getTime() - pause.from.getTime();
      assert.ok(length >= HOUR && length < 1.5 * HOUR, `a pause of ${String(length)} ms`);
    });
  }

  it("counts an open wait up to its expiry, and keeps to its thread", async () => {
    const expiresAt = new Date(Date.now() + HOUR);
    await park("checks", expiresAt);
    assert.deepEqual(
      (await log.pauses(KEY)).map((pause) => pause.to),
      [expiresAt],
    );
    assert.deepEqual(await log.pauses("octo-org/widgets#8"), []);
  });

  it("follows its pull request through a repository rename", async () => {
    const threads = new PgThreadStore(testDb.db, { fence });
    await threads.ensure(KEY, "octo-org/widgets", 7, "repo-42");
    await park("checks");
    await waits.clear(KEY);
    await park("queue");
    await threads.ensure("octo-org/gadgets#7", "octo-org/gadgets", 7, "repo-42");
    assert.equal((await log.pauses("octo-org/gadgets#7")).length, 2);
    assert.deepEqual(await log.pauses(KEY), []);
  });

  it("is pruned by retention", async () => {
    await park("checks");
    await waits.clear(KEY);
    await testDb.db.query(`UPDATE wait_log SET ended_at = now() - interval '200 days'`);
    const rules = retentionRules(DEFAULT_RETENTION_DAYS).filter((r) => r.table === "wait_log");
    const [result] = await runRetention(driver, rules);
    assert.deepEqual([result?.status, result?.rows], ["done", 1]);
  });
});

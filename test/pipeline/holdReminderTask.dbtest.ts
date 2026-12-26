import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import { ownershipWriteFence } from "../../src/core/ownershipFence.js";
import { PgJobStore } from "../../src/core/queue.js";
import { runTick } from "../../src/core/tick.js";
import type { JobNeed } from "../../src/core/types.js";
import { HOLD_REMINDER_EFFECT } from "../../src/pipeline/handlers/holdReminder.js";
import { createHoldReminderTask, dueReminders } from "../../src/pipeline/holdReminderTask.js";
import { LIVE_KEY_SUFFIX } from "../../src/forge/writeGuard.js";
import { openTestDb } from "../core/support/testDb.js";
import type { TestDb } from "../core/support/testDb.js";
import { FakeClock } from "../fakes/clock.js";
import { MemoryLogger } from "../fakes/logger.js";

const WIDGETS = { forgeId: "main", slug: "octo-org/widgets" };
const AFTER_SECONDS = 3 * 86_400;
const KEY = "octo-org/widgets#7";

describe("the look for forgotten holds", () => {
  let scratch: TestDb;
  before(async () => {
    scratch = await openTestDb();
  });
  after(async () => {
    await scratch.close();
  });
  beforeEach(async () => {
    await scratch.db.query("TRUNCATE thread, job, delivery, effect, hold, opt_in CASCADE");
    await thread(KEY, 7);
  });

  const thread = (key: string, pr: number, closed = false, repo = WIDGETS.slug) =>
    scratch.db.query(
      `INSERT INTO thread (thread_key, repo, pr, forge, closed_at)
       VALUES ($1, $2, $3, '', CASE WHEN $4 THEN now() END)`,
      [key, repo, pr, closed],
    );
  const reminded = (name: string, { state = "confirmed", shadow = false } = {}) =>
    scratch.db.query(
      `INSERT INTO effect (thread_key, kind, key, state, detail)
       VALUES ($1, $2, $3, $4, CASE WHEN $5 THEN '{"shadow": true}'::jsonb END)`,
      [KEY, HOLD_REMINDER_EFFECT, name, state, shadow],
    );
  const hold = (id: string, days: number, lifted = false, key = KEY) =>
    scratch.db.query(
      `INSERT INTO hold (thread_key, id, reason, placed_by_id, placed_by_login, placed_at, lifted_by_id, lifted_at)
       VALUES ($1, $2, 'held', 'u-mona', 'mona', now() - make_interval(days => $3),
               CASE WHEN $4 THEN 'u-mona' END, CASE WHEN $4 THEN now() END)`,
      [key, id, days, lifted],
    );
  const due = async (shadow = false) => {
    const repos = [{ ref: WIDGETS, shadow }];
    return (await dueReminders(scratch.db, repos, "main", AFTER_SECONDS)).map(({ hold: id }) => id);
  };

  const optIn = (key = KEY, shadow = false) =>
    scratch.db.query(
      "INSERT INTO opt_in (thread_key, shadow, opted_in_at) VALUES ($1, $2, now())",
      [key, shadow],
    );

  it("finds a hold by comment that is three days old, and no other hold", async () => {
    await optIn();
    await hold("comment:21", 4);
    await hold("comment:22", 2);
    await hold("comment:23", 4, true);
    await hold("description:1", 4);
    await hold("stop:24", 4);
    assert.deepEqual(await due(), ["comment:21"]);
    await reminded("comment:21");
    assert.deepEqual(await due(), [], "once per hold");
  });

  it("does not take a reminder that shadow mode held back for one that was posted", async () => {
    await optIn(KEY, true);
    await hold("comment:21", 4);
    assert.deepEqual(await due(true), ["comment:21"]);
    await reminded("comment:21", { shadow: true });
    assert.deepEqual(await due(true), [], "once in shadow mode");
    // The repository goes live, and the opt-in is recorded for that.
    assert.deepEqual(await due(), []);
    await optIn();
    assert.deepEqual(await due(), ["comment:21"]);
    await reminded(`comment:21${LIVE_KEY_SUFFIX}`);
    assert.deepEqual(await due(), []);
    assert.deepEqual(await due(true), []);
  });

  it("asks again when it is not known that the reminder was posted", async () => {
    await optIn();
    await hold("comment:21", 4);
    await reminded("comment:21", { state: "attempted" });
    assert.deepEqual(await due(), ["comment:21"]);
  });

  it("looks only at opted-in, open pull requests of the served repositories", async () => {
    const [closed, foreign] = ["octo-org/widgets#8", "octo-org/gadgets#9"];
    await thread(closed, 8, true);
    await thread(foreign, 9, false, "octo-org/gadgets");
    await optIn(closed);
    await optIn(foreign);
    await hold("comment:31", 4, false, closed);
    await hold("comment:32", 4, false, foreign);
    await hold("comment:33", 4);
    assert.deepEqual(await due(), []);
    await optIn();
    assert.deepEqual(await due(), ["comment:33"]);
  });

  it("queues one job for a hold, however often it runs", async () => {
    await optIn();
    await hold("comment:21", 4);
    const jobs = new PgJobStore(scratch.db, {
      fence: ownershipWriteFence(() => null),
      onExhausted: () => [],
    });
    const task = createHoldReminderTask({
      due: () => dueReminders(scratch.db, [{ ref: WIDGETS, shadow: false }], "main", AFTER_SECONDS),
      jobs,
      defaultForgeId: "main",
    });
    const clock = new FakeClock();
    for (let i = 0; i < 2; i += 1) {
      const log = new MemoryLogger();
      const options = { capabilities: new Set<JobNeed>(), clock, log };
      const report = await runTick([task], { ...options, signal: new AbortController().signal });
      assert.equal(report.ok, true);
      clock.advance(3_600_000);
    }
    const queued = await jobs.list({ threadKey: KEY, states: ["queued"] });
    assert.deepEqual(
      queued.map(({ kind, payload }) => [kind, payload["notice"], payload["hold"], payload["pr"]]),
      [["run.notice", "hold-reminder", "comment:21", 7]],
    );
  });
});

import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import { ownershipWriteFence } from "../../src/core/ownershipFence.js";
import { PgJobStore } from "../../src/core/queue.js";
import { runTick } from "../../src/core/tick.js";
import { clearToMerge, createClearLookTask } from "../../src/pipeline/clearLookTask.js";
import { REVIEW_CHECK_EFFECT } from "../../src/pipeline/handlers/reviewCheck.js";
import { openTestDb } from "../core/support/testDb.js";
import type { TestDb } from "../core/support/testDb.js";
import { FakeClock } from "../fakes/clock.js";
import { MemoryLogger } from "../fakes/logger.js";

const WIDGETS = { forgeId: "main", slug: "octo-org/widgets" };
const HEAD = "a".repeat(40);

describe("the regular look at a check that says clear", () => {
  let scratch: TestDb;
  before(async () => {
    scratch = await openTestDb();
  });
  after(async () => {
    await scratch.close();
  });
  beforeEach(async () => {
    await scratch.db.query("TRUNCATE thread, job, delivery, effect, opt_in CASCADE");
  });

  const thread = async (pr: number, { repo = WIDGETS.slug, optedIn = true } = {}) => {
    const key = `${repo}#${String(pr)}`;
    await scratch.db.query(
      "INSERT INTO thread (thread_key, repo, pr, forge, head_sha) VALUES ($1, $2, $3, '', $4)",
      [key, repo, pr, HEAD],
    );
    if (optedIn) {
      await scratch.db.query(
        "INSERT INTO opt_in (thread_key, shadow, opted_in_at) VALUES ($1, false, now())",
        [key],
      );
    }
    return key;
  };
  /** Hail said this in the check, so many minutes ago. */
  const said = (key: string, reason: string, minutes: number, head = HEAD, turn = 1) =>
    scratch.db.query(
      `INSERT INTO effect (thread_key, kind, key, state, head, updated_at)
       VALUES ($1, $2, $3, 'confirmed', $4, now() - make_interval(mins => $5))`,
      [key, REVIEW_CHECK_EFFECT, `${head}:clear:${reason}:${String(turn)}`, head, minutes],
    );
  /** A write of another kind of certainty, five minutes ago. */
  const wrote = (key: string, reason: string, state: string, detail: object = {}) =>
    scratch.db.query(
      `INSERT INTO effect (thread_key, kind, key, state, head, detail, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, now() - interval '5 minutes')`,
      [key, REVIEW_CHECK_EFFECT, `${HEAD}:clear:${reason}:9`, state, HEAD, JSON.stringify(detail)],
    );
  const due = () => clearToMerge(scratch.db, [WIDGETS], "main");

  it("finds those where the last word at the present head is clear", async () => {
    const clear = await thread(1);
    await said(clear, "not-reviewed", 30);
    await said(clear, "clear", 20);
    const held = await thread(2);
    await said(held, "clear", 20);
    await said(held, "hold", 10);
    const again = await thread(3);
    await said(again, "clear", 30);
    await said(again, "hold", 20);
    await said(again, "clear", 10, HEAD, 2);
    await said(await thread(4), "clear", 20, "b".repeat(40));
    await said(await thread(5, { optedIn: false }), "clear", 20);
    await said(await thread(6, { repo: "octo-org/gadgets" }), "clear", 20);
    const fixing = await thread(8);
    await said(fixing, "fixing", 5);
    const told = await thread(9);
    await said(told, "merge-test", 5);
    await said(await thread(10), "merge-test", 70);
    await thread(7);
    assert.deepEqual(await due(), [clear, again, fixing, told]);

    await scratch.db.query("UPDATE thread SET closed_at = now() WHERE thread_key = $1", [clear]);
    assert.deepEqual(await due(), [again, fixing, told]);
  });

  it("goes by what Hail is known to have said", async () => {
    const unsure = await thread(1);
    await said(unsure, "clear", 20);
    await wrote(unsure, "hold", "reserved");
    await wrote(await thread(2), "clear", "reserved");
    await wrote(await thread(3), "clear", "confirmed", { shadow: true });
    assert.deepEqual(await due(), [unsure]);
  });

  it("queues one look for each, however often it runs", async () => {
    await said(await thread(1), "clear", 20);
    const jobs = new PgJobStore(scratch.db, {
      ...{ fence: ownershipWriteFence(() => null), onExhausted: () => [] },
    });
    const task = createClearLookTask({ due, jobs, defaultForgeId: "main" });
    const tick = () =>
      runTick([task], {
        ...{ capabilities: new Set<never>(), clock: new FakeClock(), log: new MemoryLogger() },
        signal: new AbortController().signal,
      });
    await Promise.all([tick(), tick()]);
    await tick();
    const { rows } = await scratch.db.query("SELECT kind, thread_key, state FROM job");
    assert.deepEqual(rows, [
      { kind: "run.review-check", thread_key: "octo-org/widgets#1", state: "queued" },
    ]);
  });
});

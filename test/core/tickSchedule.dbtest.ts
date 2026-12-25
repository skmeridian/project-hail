import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import { PgTickSchedule } from "../../src/core/tickSchedule.js";
import { openTestDb } from "./support/testDb.js";
import type { TestDb } from "./support/testDb.js";

const HOUR = 3_600_000;

describe("PgTickSchedule", () => {
  let testDb: TestDb;
  before(async () => {
    testDb = await openTestDb();
  });
  after(async () => {
    await testDb.close();
  });
  beforeEach(async () => {
    await testDb.db.query("TRUNCATE scheduled_task");
  });
  const schedule = (scope = "hail-one") => new PgTickSchedule(testDb.db, scope);
  const passes = (minutes: number) =>
    testDb.db.query(
      "UPDATE scheduled_task SET started_at = started_at - make_interval(mins => $1)",
      [minutes],
    );

  it("gives a task to one of many that ask at once, the first time and every time it is due", async () => {
    for (let round = 0; round < 3; round += 1) {
      const answers = await Promise.all(
        Array.from({ length: 8 }, () => schedule().take("retention", HOUR)),
      );
      assert.equal(answers.filter(Boolean).length, 1);
      await passes(61);
    }
  });

  it("keeps tasks and instances apart, and says no until the interval is over", async () => {
    assert.equal(await schedule().take("retention", HOUR), true);
    assert.equal(await schedule().take("ingest.poll", HOUR), true);
    assert.equal(await schedule("hail-two").take("retention", HOUR), true);
    await passes(59);
    assert.equal(await schedule().take("retention", HOUR), false);
    await passes(2);
    assert.equal(await schedule().take("retention", HOUR), true);
  });

  it("does not give out what a timer has just begun", async () => {
    await schedule().record(["retention", "ingest.poll", "retention"]);
    await schedule().record(["retention"]);
    assert.equal(await schedule().take("retention", HOUR), false);
    assert.equal(await schedule().take("ingest.poll", HOUR), false);
    assert.equal(await schedule().take("threads.unseen", HOUR), true);
  });
});

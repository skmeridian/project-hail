import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import { createAdvisoryLock, createTryAdvisoryLock } from "../../src/core/advisoryLock.js";
import { TransientError } from "../../src/core/types.js";
import { openTestDb } from "./support/testDb.js";
import type { TestDb } from "./support/testDb.js";

const skip = process.env["HAIL_TEST_DATABASE_URL"] === undefined;
const KEY = "/srv/hail/cache/widgets.git";

describe("a Postgres advisory lock on a directory", { skip, timeout: 30_000 }, () => {
  let testDb: TestDb;
  before(async () => {
    testDb = await openTestDb();
  });
  after(async () => {
    await testDb.close();
  });
  const locker = () => createAdvisoryLock(testDb.db, { retryMs: 10 });

  it("lets one holder in at a time, and the next one after the release", async () => {
    const release = await locker()(KEY);
    let entered = false;
    const second = locker()(KEY).then((give) => {
      entered = true;
      return give;
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(entered, false);
    await release();
    await (
      await second
    )();
  });

  it("does not make different directories wait for each other", async () => {
    const release = await locker()(KEY);
    await (
      await locker()(`${KEY}/other`)
    )();
    await release();
  });

  it("stops waiting when the signal aborts, and leaves the lock usable", async () => {
    const release = await locker()(KEY);
    const reason = new Error("the job was cancelled");
    const abort = new AbortController();
    const waiting = locker()(KEY, abort.signal);
    abort.abort(reason);
    await assert.rejects(waiting, reason);
    await release();
    await (
      await locker()(KEY)
    )();
  });

  it("can be asked for without waiting, and answers null while somebody holds it", async () => {
    const attempt = createTryAdvisoryLock(testDb.db);
    const release = await locker()(KEY);
    assert.equal(await attempt(KEY), null);
    await release();
    const held = await attempt(KEY);
    assert.ok(held);
    assert.equal(await attempt(KEY), null, "also in the same process");
    await held();
    await (
      await locker()(KEY)
    )();
  });

  it("is free once the holder's connection is gone, and the holder learns of it", async () => {
    const release = await locker()(KEY);
    // Only this lock's holder: other tests use the same server at the same time.
    const { rowCount } = await testDb.db.query(
      `SELECT pg_terminate_backend(pid) FROM pg_locks
        WHERE locktype = 'advisory' AND granted
          AND ((classid::bigint << 32) | objid::bigint) = hashtextextended($1, 0)`,
      [`workspace:${KEY}`],
    );
    assert.equal(rowCount, 1);
    const next = await locker()(KEY);
    await assert.rejects(release(), TransientError);
    await next();
  });
});

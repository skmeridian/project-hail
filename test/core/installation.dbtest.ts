// A database that came out of a backup does not know what was done after it.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import type { Queryable } from "../../src/core/db.js";
import { PgEffectLedger } from "../../src/core/effects.js";
import { LOOK_FIRST_DAYS, mayHaveForgotten } from "../../src/core/installation.js";
import { unfenced } from "../../src/core/ownershipFence.js";
import { MemoryLogger } from "../fakes/logger.js";
import { openTestDb } from "./support/testDb.js";
import type { TestDb } from "./support/testDb.js";

const KEY = ["octo-org/widgets#1", "notice", "k"] as const;

describe("mayHaveForgotten", () => {
  let testDb: TestDb;
  let log: MemoryLogger;
  before(async () => {
    testDb = await openTestDb();
  });
  after(() => testDb.close());
  beforeEach(async () => {
    log = new MemoryLogger();
    await testDb.db.query("UPDATE installation SET server = NULL, restored_at = NULL");
    await testDb.db.query("TRUNCATE effect");
  });
  const events = (): string[] => log.names();
  const ask = (): Promise<boolean> => mayHaveForgotten(testDb.db, log);
  const from = (server: string) => testDb.db.query("UPDATE installation SET server = $1", [server]);

  it("says no on the first start and on every later one", async () => {
    assert.equal(await ask(), false);
    assert.equal(await ask(), false);
    assert.deepEqual(events(), []);
  });

  it("notices once that the tables came from another server, and remembers it", async () => {
    await from("7000000000000000001:16384:1");
    assert.equal(await ask(), true);
    assert.equal(await ask(), true);
    assert.deepEqual(events(), ["database.restored.warn"]);
  });

  it("notices another database, and another timeline, on the same server", async () => {
    await ask();
    const { rows } = await testDb.db.query<{ server: string }>("SELECT server FROM installation");
    const [id, oid, line] = (rows[0]?.server ?? "").split(":");
    assert.ok(id !== undefined && oid !== undefined && line !== undefined);
    await from(`${id}:1:${line}`);
    assert.equal(await ask(), true);
    await testDb.db.query("UPDATE installation SET restored_at = NULL");
    await from(`${id}:${oid}:99`);
    assert.equal(await ask(), true);
  });

  it("stops looking first after the time is over", async () => {
    await from("7000000000000000001:16384:1");
    await ask();
    await testDb.db.query(
      "UPDATE installation SET restored_at = now() - make_interval(days => $1, secs => 1)",
      [LOOK_FIRST_DAYS],
    );
    assert.equal(await ask(), false);
  });

  it("looks first when the server does not say who it is, and passes on a lost connection", async () => {
    const failing = (code: string): Queryable => ({
      query: () => Promise.reject(Object.assign(new Error("no"), { code })),
    });
    assert.equal(await mayHaveForgotten(failing("42501"), log), true);
    assert.deepEqual(events(), ["database.server-unknown.warn"]);
    await assert.rejects(mayHaveForgotten(failing("57P01"), log));
  });

  it("does not make a write again that only the code host knows of", async () => {
    let made = 1; // Made before the restore; the backup has no row of it.
    const write = (): Promise<void> => {
      made += 1;
      return Promise.resolve();
    };
    const probe = () => Promise.resolve({ happened: made > 0 });
    const ledger = new PgEffectLedger(testDb.db, { fence: unfenced("test"), looksFirst: true });
    assert.deepEqual(await ledger.once(...KEY, write, { probe }), {
      ran: false,
      state: "confirmed",
    });
    assert.equal(made, 1);
    assert.equal(await ledger.has(...KEY), true);
  });

  it("asks the code host also when the backup says that nothing was sent yet", async () => {
    let made = 0;
    const write = (): Promise<void> => {
      made += 1;
      return Promise.resolve();
    };
    const ledger = new PgEffectLedger(testDb.db, {
      ...{ fence: unfenced("test"), looksFirst: true, staleReservationSeconds: 1 },
    });
    await ledger.reserve(...KEY);
    await testDb.db.query("UPDATE effect SET updated_at = now() - interval '1 day'");
    const probe = () => Promise.resolve({ happened: true });
    assert.equal((await ledger.once(...KEY, write, { probe })).ran, false);
    assert.equal(made, 0);
    assert.equal(await ledger.has(...KEY), true);
  });

  it("makes a write that the code host does not know of, once", async () => {
    let made = 0;
    const write = (): Promise<void> => {
      made += 1;
      return Promise.resolve();
    };
    const probe = () => Promise.resolve({ happened: made > 0 });
    const ledger = new PgEffectLedger(testDb.db, { fence: unfenced("test"), looksFirst: true });
    assert.equal((await ledger.once(...KEY, write, { probe })).ran, true);
    assert.equal((await ledger.once(...KEY, write, { probe })).ran, false);
    assert.equal(made, 1);
  });
});

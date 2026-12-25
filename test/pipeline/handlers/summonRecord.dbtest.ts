// The marker-free summon record over the Postgres effect ledger.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import { PgEffectLedger } from "../../../src/core/effects.js";
import { unfenced } from "../../../src/core/ownershipFence.js";
import {
  SUMMON_COMMENT_EFFECT,
  summonRecord,
} from "../../../src/pipeline/handlers/externalChain.js";
import type { SummonRecord } from "../../../src/reviewers/types.js";
import { openTestDb } from "../../core/support/testDb.js";
import type { TestDb } from "../../core/support/testDb.js";

const THREAD = "fake:octo-org/widgets#1";
const fence = unfenced("summon record test without an owner");
let testDb: TestDb;

before(async () => {
  testDb = await openTestDb();
});
after(async () => {
  await testDb.close();
});

/** A record as a new process would build it: nothing is carried over but the database. */
const open = (key: string, live = true): SummonRecord =>
  summonRecord(
    new PgEffectLedger(testDb.db, { fence }),
    THREAD,
    { key, head: "abc" },
    () => Promise.resolve(["c-0"]),
    live,
  );

describe("summonRecord over PgEffectLedger", () => {
  it("survives a restart in every state, keeps the earliest absence, and forgets it on request", async () => {
    const key = "helper:abc:1";
    assert.equal(await open(key).read(), null);
    await open(key).begin(new Date());
    const begun = await open(key).read();
    assert.ok(begun?.state === "attempted");
    assert.equal(begun.absentSince, undefined);
    const first = new Date("2026-01-01T00:00:00.000Z");
    await open(key).noteAbsent(first);
    await open(key).noteAbsent(new Date("2026-01-01T00:05:00.000Z"));
    const absent = await open(key).read();
    assert.ok(absent?.state === "attempted");
    assert.equal(absent.absentSince, first.toISOString());
    await open(key).noteAbsent(null);
    const forgotten = await open(key).read();
    assert.ok(forgotten?.state === "attempted");
    assert.equal(forgotten.absentSince, undefined);
    await open(key).confirm("c-9");
    await open(key).begin(new Date());
    assert.deepEqual(await open(key).read(), { state: "posted", commentId: "c-9" });
    const cleared = new PgEffectLedger(testDb.db, { fence }).clearHead(
      THREAD,
      SUMMON_COMMENT_EFFECT,
      "abc",
    );
    assert.equal(await cleared, 1, "the record is bound to the head");
  });

  it("stores nothing while the repository is not live", async () => {
    const key = "helper:abc:2";
    await open(key, false).begin(new Date());
    await open(key, false).noteAbsent(new Date());
    await open(key, false).confirm("c-1");
    assert.equal(await open(key).read(), null);
  });
});

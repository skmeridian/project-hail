// The behavioural contract of the hold store, written once and run against
// Postgres and the in-memory fake.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { HoldStore } from "../../../src/core/types.js";

const T1 = "octo-org/widgets#1";
const T2 = "octo-org/widgets#2";
const ALICE = { id: "1001", login: "alice" };
const BOB = { id: "1002", login: "bob" };

/** Registers the hold store suite. `make` returns an empty store. */
export function holdStoreSuite(name: string, make: () => Promise<HoldStore>): void {
  describe(`${name}: holds`, () => {
    it("places a hold once and keeps the first record on a repeat", async () => {
      const holds = await make();
      const placed = await holds.place(T1, "h1", "wait for the release freeze", ALICE);
      assert.deepEqual(placed.placedBy, ALICE);
      assert.equal(placed.liftedAt, null);
      assert.equal(placed.liftedBy, null);
      const again = await holds.place(T1, "h1", "another reason", BOB);
      assert.deepEqual(again, placed);
      assert.equal((await holds.active(T1)).length, 1);
      assert.deepEqual(await holds.active(T2), []);
    });

    it("keeps when a hold was asked for, and says so when that is not known", async () => {
      const holds = await make();
      const said = new Date("2026-01-02T03:04:05.000Z");
      assert.deepEqual((await holds.place(T1, "h1", "freeze", ALICE, said)).saidAt, said);
      assert.equal((await holds.place(T1, "h2", "freeze", ALICE)).saidAt, null);
      await holds.place(T1, "h1", "freeze", ALICE, new Date("2026-02-02T03:04:05.000Z"));
      const times = (await holds.active(T1)).map((hold) => [hold.id, hold.saidAt]);
      assert.deepEqual(
        new Map(times as [string, Date | null][]),
        new Map([
          ["h1", said],
          ["h2", null],
        ]),
      );
    });

    it("tells two holds of one thread apart and lifts them separately", async () => {
      const holds = await make();
      await holds.place(T1, "h1", "first", ALICE);
      await holds.place(T1, "h2", "second", BOB);
      await holds.place(T2, "h1", "elsewhere", ALICE);
      assert.equal(await holds.lift(T1, "h1", BOB), true);
      assert.deepEqual(
        (await holds.active(T1)).map((hold) => hold.id),
        ["h2"],
      );
      assert.equal((await holds.active(T2)).length, 1);
    });

    it("keeps the first lifter and never re-opens a lifted hold", async () => {
      const holds = await make();
      await holds.place(T1, "h1", "first", ALICE);
      assert.equal(await holds.lift(T1, "missing", ALICE), false);
      assert.equal(await holds.lift(T1, "h1", BOB), true);
      assert.equal(await holds.lift(T1, "h1", ALICE), false);
      // The marker is still in the description, so the host records it again:
      // that must not bring the hold back.
      const again = await holds.place(T1, "h1", "first", ALICE);
      assert.deepEqual(again.liftedBy, BOB);
      assert.ok(again.liftedAt instanceof Date);
      assert.deepEqual(await holds.active(T1), []);
      const history = await holds.history(T1);
      assert.equal(history.length, 1);
      assert.deepEqual(history[0]?.placedBy, ALICE);
      assert.deepEqual(history[0].liftedBy, BOB);
    });
  });
}

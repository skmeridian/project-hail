// Behaviour of remembering merges without an answer. The in-memory fake and
// Postgres both run it, so a row that is not a result cannot drift.
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";

import type { ScanResult, ScanResultStore, ScanSubject } from "../../src/core/scanResultsPg.js";

const KEY = "octo-org/widgets#7";
const ID = {
  repoId: "https://forge.example#id:101",
  pr: 7,
  kind: "base-changes" as const,
  configHash: "config-1",
};
const HEAD: ScanSubject = { ...ID, head: "a".repeat(40), base: "b".repeat(40) };
const BLOCKED: ScanResult = { outcome: "blocked", findings: [{ path: "src/a.ts" }] };
const CLEAN: ScanResult = { outcome: "clean", findings: [] };

/** Registers the shared tests. `make` returns an empty store each time. */
export function scanResultContract(name: string, make: () => Promise<ScanResultStore>): void {
  describe(`scan result contract: ${name}`, () => {
    let store: ScanResultStore;
    beforeEach(async () => {
      store = await make();
    });

    it("remembers what a scan learned without answering for the head", async () => {
      assert.equal(await store.kept(ID), null);
      await store.keep(KEY, ID, [{ merge: "m" }]);
      assert.deepEqual(await store.kept(ID), [{ merge: "m" }]);
      assert.equal(await store.find(HEAD), null);
      assert.equal(await store.find({ ...ID, head: "-", base: "-" }), null);
      assert.equal(await store.scannedAt(HEAD), null);
      assert.equal(await store.cleanAtOtherBase(HEAD), null);
      assert.equal(await store.moveToBase(KEY, { ...HEAD, base: "c".repeat(40) }, "-"), false);
      assert.equal(await store.kept({ ...ID, configHash: "config-2" }), null);
      // The progress row is newer than a scan that started earlier. The answer still wins.
      await store.save(KEY, HEAD, BLOCKED, 5_000, [{ merge: "n" }]);
      assert.deepEqual(await store.find(HEAD), BLOCKED);
      assert.deepEqual(await store.kept(ID), [{ merge: "n" }]);
      await store.keep(KEY, ID, [{ merge: "p" }]);
      assert.deepEqual(await store.find(HEAD), BLOCKED, "keeping more does not erase the answer");
      assert.deepEqual(await store.kept(ID), [{ merge: "p" }]);
    });

    it("keeps the answer of the scan that started last", async () => {
      await store.save(KEY, HEAD, BLOCKED, 0);
      await store.save(KEY, { ...HEAD, head: "0".repeat(40) }, CLEAN, 10_000);
      assert.deepEqual(await store.find(HEAD), BLOCKED);
    });
  });
}

// Behaviour every ownership store must have. Run against the in-memory fake
// (unit test) and against Postgres (integration test).
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";

import type { RepoOwnershipStore } from "../../src/core/types.js";

/** A store under test and a way to let its leases age without waiting. */
export interface OwnershipSubject {
  readonly store: RepoOwnershipStore;
  /** The same table as another process sees it. */
  readonly sibling: RepoOwnershipStore;
  /** Makes every stored lease `ms` older, as if that much time had passed. */
  readonly advance: (ms: number) => Promise<void>;
}

const REPO = "https://forge.example#id:101";
const OTHER_REPO = "https://forge.example#id:202";
const LONG = 60_000;

/** Registers the shared ownership tests. `make` returns an empty store. */
export function repoOwnershipContract(name: string, make: () => Promise<OwnershipSubject>): void {
  describe(`repo ownership contract: ${name}`, () => {
    let store: RepoOwnershipStore;
    let sibling: RepoOwnershipStore;
    let advance: (ms: number) => Promise<void>;
    beforeEach(async () => {
      ({ store, sibling, advance } = await make());
    });

    it("starts with no owner, and nothing to renew or release", async () => {
      assert.equal(await store.owner(REPO), null);
      assert.equal(await store.renew(REPO, "hail-a", LONG), false);
      assert.equal(await store.release(REPO, "hail-a"), false);
    });

    it("gives the lease to the first claimant and names it to the second", async () => {
      const first = await store.claim(REPO, "hail-a", LONG);
      assert.ok(first.held);
      assert.equal(first.taken, true);
      assert.equal(first.ownership.instanceId, "hail-a");
      assert.equal(first.ownership.expiresAt.getTime() - first.ownership.claimedAt.getTime(), LONG);
      const second = await store.claim(REPO, "hail-b", LONG);
      assert.equal(second.held, false);
      assert.ok(!second.held);
      assert.equal(second.owner?.instanceId, "hail-a");
      assert.equal((await store.owner(REPO))?.instanceId, "hail-a");
    });

    it("keeps repositories apart", async () => {
      assert.ok((await store.claim(REPO, "hail-a", LONG)).held);
      assert.ok((await store.claim(OTHER_REPO, "hail-b", LONG)).held);
      assert.equal((await store.owner(REPO))?.instanceId, "hail-a");
      assert.equal((await store.owner(OTHER_REPO))?.instanceId, "hail-b");
    });

    it("extends the holder's own lease on claim and on renew, keeping the first claim time", async () => {
      assert.ok((await store.claim(REPO, "hail-a", LONG)).held);
      await advance(20);
      const first = await store.owner(REPO);
      assert.ok(first);
      const again = await store.claim(REPO, "hail-a", LONG);
      assert.ok(again.held);
      assert.equal(again.taken, false);
      assert.equal(again.ownership.claimedAt.getTime(), first.claimedAt.getTime());
      assert.ok(again.ownership.expiresAt.getTime() > first.expiresAt.getTime());
      await advance(20);
      const aged = await store.owner(REPO);
      assert.equal(await store.renew(REPO, "hail-a", LONG), true);
      const owner = await store.owner(REPO);
      assert.ok(aged && owner && owner.expiresAt.getTime() > aged.expiresAt.getTime());
    });

    it("fences renew and release by instance id", async () => {
      await store.claim(REPO, "hail-a", LONG);
      const before = await store.owner(REPO);
      assert.equal(await store.renew(REPO, "hail-b", LONG * 10), false);
      assert.equal(await store.release(REPO, "hail-b"), false);
      assert.deepEqual(await store.owner(REPO), before);
    });

    it("lets another instance in at once after a release", async () => {
      await store.claim(REPO, "hail-a", LONG);
      assert.equal(await store.release(REPO, "hail-a"), true);
      assert.equal(await store.owner(REPO), null);
      const next = await store.claim(REPO, "hail-b", LONG);
      assert.ok(next.held && next.taken);
    });

    it("allows a takeover only after the lease expired, and then fences the old holder out", async () => {
      await store.claim(REPO, "hail-a", LONG);
      await advance(LONG);
      assert.equal(await store.owner(REPO), null);
      assert.equal(await store.renew(REPO, "hail-a", LONG), false);
      const taken = await store.claim(REPO, "hail-b", LONG);
      assert.ok(taken.held && taken.taken);
      assert.equal(await store.renew(REPO, "hail-a", LONG), false);
      assert.equal(await store.release(REPO, "hail-a"), false);
      assert.equal((await store.claim(REPO, "hail-a", LONG)).held, false);
      assert.equal((await store.owner(REPO))?.instanceId, "hail-b");
    });

    it("counts a claim of the holder's own expired lease as a new one", async () => {
      const first = await store.claim(REPO, "hail-a", LONG);
      await advance(LONG);
      const again = await store.claim(REPO, "hail-a", LONG);
      assert.ok(first.held && again.held);
      assert.equal(again.taken, true);
      // The claim time is the new one: an old one, aged by `advance`, would leave twice as long.
      // Comparing it with the first claim would fail when both fall in one millisecond.
      const { claimedAt, expiresAt } = again.ownership;
      assert.equal(expiresAt.getTime() - claimedAt.getTime(), LONG);
    });

    it("raises the epoch on every newly taken lease and on nothing else", async () => {
      const epoch = async (): Promise<number | undefined> => (await store.owner(REPO))?.epoch;
      const first = await store.claim(REPO, "hail-a", LONG);
      assert.ok(first.held);
      const start = first.ownership.epoch;
      assert.ok(Number.isSafeInteger(start) && start > 0);
      // Extending, and being asked in vain, change nothing.
      await store.claim(REPO, "hail-a", LONG);
      await store.renew(REPO, "hail-a", LONG);
      await store.claim(REPO, "hail-b", LONG);
      await store.release(REPO, "hail-b");
      assert.equal(await epoch(), start);
      // A release does not reset it, not even for the same instance.
      await store.release(REPO, "hail-a");
      await store.claim(REPO, "hail-a", LONG);
      assert.equal(await epoch(), start + 1);
      // Takeover after expiry, by another instance and back again.
      await advance(LONG);
      await store.claim(REPO, "hail-b", LONG);
      assert.equal(await epoch(), start + 2);
      await advance(LONG);
      const back = await store.claim(REPO, "hail-a", LONG);
      assert.ok(back.held && back.ownership.epoch === start + 3);
    });

    it("keeps the lease and its epoch while another process of the instance has a share", async () => {
      const first = await store.claim(REPO, "hail-a", LONG);
      const second = await sibling.claim(REPO, "hail-a", LONG);
      assert.ok(first.held && second.held && !second.taken);
      assert.notDeepEqual(first.ownership.share, second.ownership.share);
      assert.equal(await sibling.release(REPO, "hail-a"), true);
      assert.equal(await sibling.release(REPO, "hail-a"), false, "it has nothing left to give up");
      const after = await store.owner(REPO);
      assert.equal(after?.epoch, first.ownership.epoch);
      assert.deepEqual(after.share, first.ownership.share);
      assert.equal((await sibling.owner(REPO))?.share, null, "the one that left holds nothing");
      assert.equal((await store.claim(REPO, "hail-b", LONG)).held, false);
      assert.equal(await store.release(REPO, "hail-a"), true);
      assert.equal(await store.owner(REPO), null, "the last one out ends the lease");
    });

    it("lets the share of a killed process run out, and no longer than that", async () => {
      await sibling.claim(REPO, "hail-a", LONG);
      await advance(LONG / 2);
      await store.claim(REPO, "hail-a", LONG);
      await store.release(REPO, "hail-a");
      assert.equal((await store.claim(REPO, "hail-b", LONG)).held, false, "it may still be alive");
      await advance(LONG / 2);
      assert.ok((await store.claim(REPO, "hail-b", LONG)).held);
    });

    it("gives a process whose share ran out a new one, and leaves the others theirs", async () => {
      const paused = await store.claim(REPO, "hail-a", LONG);
      await advance(LONG / 2);
      const working = await sibling.claim(REPO, "hail-a", LONG);
      await advance(LONG / 2);
      assert.equal((await store.owner(REPO))?.share, null);
      assert.equal(await store.renew(REPO, "hail-a", LONG), false);
      const again = await store.claim(REPO, "hail-a", LONG);
      assert.ok(paused.held && working.held && again.held);
      assert.equal(again.taken, false);
      assert.equal(again.ownership.epoch, paused.ownership.epoch);
      assert.notDeepEqual(again.ownership.share, paused.ownership.share);
      assert.deepEqual((await sibling.owner(REPO))?.share, working.ownership.share);
      const renewed = await store.claim(REPO, "hail-a", LONG);
      assert.ok(renewed.held);
      assert.deepEqual(renewed.ownership.share, again.ownership.share, "extending keeps it");
    });

    it("refuses a lease length that is not a positive whole number, and empty ids", async () => {
      for (const ttl of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        await assert.rejects(store.claim(REPO, "hail-a", ttl), RangeError);
      }
      await assert.rejects(store.claim(REPO, "", LONG), RangeError);
      await assert.rejects(store.claim("", "hail-a", LONG), RangeError);
      assert.equal(await store.owner(REPO), null);
      await store.claim(REPO, "hail-a", LONG);
      await assert.rejects(store.renew(REPO, "hail-a", 0), RangeError);
    });

    it("gives simultaneous claims to exactly one instance", async () => {
      const instances = ["hail-a", "hail-b", "hail-c", "hail-d"];
      const claims = await Promise.all(instances.map((id) => store.claim(REPO, id, LONG)));
      const winners = claims.filter((claim) => claim.held);
      assert.equal(winners.length, 1);
      const owner = await store.owner(REPO);
      assert.ok(winners[0]?.held);
      assert.equal(owner?.instanceId, winners[0].ownership.instanceId);
    });
  });
}

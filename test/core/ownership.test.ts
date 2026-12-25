import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  assertLeaseTtl,
  holdOwnership,
  mayActOn,
  readOwnership,
  repoOwnershipId,
} from "../../src/core/ownership.js";
import type { OwnershipConfig, OwnershipReading } from "../../src/core/ownership.js";
import type { RepoOwnership } from "../../src/core/types.js";
import { MemoryLogger } from "../fakes/logger.js";
import { FakeRepoOwnershipStore } from "../fakes/repoOwnershipStore.js";
import { repoOwnershipContract } from "./repoOwnership.contract.js";

function clocked(): { store: FakeRepoOwnershipStore; advance: (ms: number) => Promise<void> } {
  let now = new Date("2026-03-01T12:00:00Z").getTime();
  const store = new FakeRepoOwnershipStore(() => new Date(now));
  return { store, advance: (ms) => Promise.resolve(void (now += ms)) };
}

repoOwnershipContract("in-memory fake", () => Promise.resolve(clocked()));

const REPO = repoOwnershipId("https://forge.example", { slug: "octo-org/widgets", id: "101" });
const lease = (instanceId: string, repoId = REPO): RepoOwnership => ({
  repoId,
  instanceId,
  claimedAt: new Date("2026-03-01T12:00:00Z"),
  expiresAt: new Date("2026-03-01T12:01:00Z"),
});
const mine: OwnershipReading = { readable: true, owner: lease("hail-a") };
const live: OwnershipConfig = { instanceId: "hail-a", repo: { mode: "live", owned: true } };

describe("repoOwnershipId", () => {
  it("prefers the immutable id and folds the forge address", () => {
    assert.equal(REPO, "https://forge.example#id:101");
    assert.equal(
      repoOwnershipId(" HTTPS://Forge.Example// ", { slug: "renamed/widgets", id: "101" }),
      REPO,
    );
  });

  it("falls back to the slug without regard to letter case", () => {
    assert.equal(
      repoOwnershipId("https://forge.example/", { slug: "Octo-Org/Widgets" }),
      "https://forge.example#slug:octo-org/widgets",
    );
  });

  it("keeps the same repository name on two forges apart", () => {
    const repo = { slug: "octo-org/widgets" };
    assert.notEqual(
      repoOwnershipId("https://forge.example", repo),
      repoOwnershipId("https://other.example", repo),
    );
  });
});

describe("mayActOn", () => {
  it("allows the holder, in the repository's mode", () => {
    assert.deepEqual(mayActOn(REPO, mine, live), { allowed: true, mode: "live" });
    assert.deepEqual(
      mayActOn(REPO, mine, { instanceId: "hail-a", repo: { mode: "shadow", owned: true } }),
      { allowed: true, mode: "shadow" },
    );
  });

  it("refuses when the lease could not be read", () => {
    assert.deepEqual(mayActOn(REPO, { readable: false }, live), {
      allowed: false,
      reason: "ownership-unreadable",
    });
  });

  it("refuses without a lease, with another instance's lease, or with a lease for another repository", () => {
    assert.deepEqual(mayActOn(REPO, { readable: true, owner: null }, live), {
      allowed: false,
      reason: "unclaimed",
    });
    for (const owner of [lease("hail-b"), lease("hail-a", "https://forge.example#id:202")]) {
      assert.deepEqual(mayActOn(REPO, { readable: true, owner }, live), {
        allowed: false,
        reason: "owned-by-another-instance",
      });
    }
    const nameless: OwnershipReading = { readable: true, owner: lease("") };
    assert.equal(mayActOn(REPO, nameless, { ...live, instanceId: "" }).allowed, false);
  });

  it("refuses a repository that is not listed, not routed here or off, whoever holds the lease", () => {
    const refusal = (repo: OwnershipConfig["repo"]): unknown =>
      mayActOn(REPO, mine, { instanceId: "hail-a", repo });
    assert.deepEqual(refusal(undefined), { allowed: false, reason: "not-listed" });
    assert.deepEqual(refusal({ mode: "live", owned: false }), {
      allowed: false,
      reason: "not-routed-here",
    });
    assert.deepEqual(refusal({ mode: "off", owned: true }), { allowed: false, reason: "off" });
  });
});

describe("readOwnership", () => {
  it("turns a failed read into an unreadable answer, which is a refusal", async () => {
    const { store } = clocked();
    await store.claim(REPO, "hail-a", 60_000);
    assert.equal(mayActOn(REPO, await readOwnership(store, REPO), live).allowed, true);
    store.failNext();
    const reading = await readOwnership(store, REPO);
    assert.deepEqual(reading, { readable: false });
    assert.equal(mayActOn(REPO, reading, live).allowed, false);
  });
});

describe("holdOwnership", () => {
  const OTHER = "https://forge.example#id:202";
  const THIRD = "https://forge.example#id:303";

  it("takes free leases, extends its own, and reports the ones it was denied or could not read", async () => {
    const { store } = clocked();
    const log = new MemoryLogger();
    const a = { instanceId: "hail-a", ttlMs: 60_000 };
    await store.claim(OTHER, "hail-b", 60_000);

    const first = await holdOwnership(store, [REPO, OTHER], a, log);
    assert.deepEqual(
      [...first],
      [
        [REPO, "taken"],
        [OTHER, "denied"],
      ],
    );
    assert.deepEqual(log.names(), ["ownership.claimed", "ownership.denied"]);
    assert.equal(log.events[1]?.fields["owner"], "hail-b");

    store.failNext();
    const second = await holdOwnership(store, [THIRD, REPO], a, log);
    assert.deepEqual(
      [...second],
      [
        [THIRD, "unreadable"],
        [REPO, "held"],
      ],
    );
    assert.deepEqual(log.names().slice(2), ["ownership.unreadable"]);
    assert.equal((await store.owner(OTHER))?.instanceId, "hail-b");
  });

  it("takes over only after the other instance's lease ran out", async () => {
    const { store, advance } = clocked();
    const log = new MemoryLogger();
    await store.claim(REPO, "hail-b", 1_000);
    const a = { instanceId: "hail-a", ttlMs: 60_000 };
    await advance(999);
    assert.equal((await holdOwnership(store, [REPO], a, log)).get(REPO), "denied");
    await advance(1);
    assert.equal((await holdOwnership(store, [REPO], a, log)).get(REPO), "taken");
  });

  it("does not hide a lease length that can never work", async () => {
    const { store } = clocked();
    const bad = { instanceId: "hail-a", ttlMs: 0 };
    await assert.rejects(holdOwnership(store, [REPO], bad, new MemoryLogger()), RangeError);
    assert.throws(() => {
      assertLeaseTtl(0.5);
    }, RangeError);
  });
});

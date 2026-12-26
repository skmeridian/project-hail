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

function clocked() {
  let now = new Date("2026-03-01T12:00:00Z").getTime();
  const store = new FakeRepoOwnershipStore(() => new Date(now));
  const advance = (ms: number): Promise<void> => Promise.resolve(void (now += ms));
  return { store, sibling: store.sibling("process-2"), advance };
}

repoOwnershipContract("in-memory fake", () => Promise.resolve(clocked()));

const REPO = "https://forge.example#id:101";
const SHARE = { process: "process-1", since: "then" };
const lease = (instanceId: string, repoId = REPO): RepoOwnership => ({
  repoId,
  instanceId,
  epoch: 7,
  claimedAt: new Date("2026-03-01T12:00:00Z"),
  expiresAt: new Date("2026-03-01T12:01:00Z"),
  share: SHARE,
});
const mine: OwnershipReading = { readable: true, owner: lease("hail-a") };
const live: OwnershipConfig = { instanceId: "hail-a", repo: { mode: "live", owned: true } };

it("refuses a process whose own share ran out, although its instance holds the lease", () => {
  const owner = { ...lease("hail-a"), share: null };
  const refused = { allowed: false, reason: "lease-lapsed" };
  assert.deepEqual(mayActOn(REPO, { readable: true, owner }, live), refused);
});

describe("repoOwnershipId", () => {
  it("uses the immutable id and folds the forge address", () => {
    const repo = { slug: "octo-org/widgets", id: "101" };
    assert.equal(repoOwnershipId("https://forge.example", repo), REPO);
    const renamed = { slug: "renamed/widgets", id: "101" };
    assert.equal(repoOwnershipId(" HTTPS://Forge.Example// ", renamed), REPO);
  });

  it("gives no key to a repository without a stable id, which may then not be acted on", async () => {
    const nameOnly: { slug: string; id?: string } = { slug: "octo-org/widgets" };
    for (const repo of [nameOnly, { ...nameOnly, id: "" }, { ...nameOnly, id: "  " }]) {
      assert.equal(repoOwnershipId("https://forge.example", repo), null);
    }
    const refused = { allowed: false, reason: "no-stable-id" };
    assert.deepEqual(mayActOn(null, mine, live), refused);
    const { store } = clocked();
    assert.deepEqual(mayActOn(null, await readOwnership(store, null), live), refused);
  });

  it("keeps the same repository name on two forges apart", () => {
    const repo = { id: "101" };
    assert.notEqual(
      repoOwnershipId("https://forge.example", repo),
      repoOwnershipId("https://other.example", repo),
    );
  });
});

describe("mayActOn", () => {
  it("allows the holder, in the repository's mode and under the lease's epoch", () => {
    assert.deepEqual(mayActOn(REPO, mine, live), {
      allowed: true,
      mode: "live",
      epoch: 7,
      share: SHARE,
    });
    assert.deepEqual(
      mayActOn(REPO, mine, { instanceId: "hail-a", repo: { mode: "shadow", owned: true } }),
      { allowed: true, mode: "shadow", epoch: 7, share: SHARE },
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
